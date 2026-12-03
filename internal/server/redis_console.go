package server

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/redis/go-redis/v9"
)

func (ss *session) redisConn(ctx context.Context, db int) (redis.Cmdable, error) {
	d := ss.ds
	cl, err := d.redisClient(ctx)
	if err != nil {
		return nil, err
	}
	if d.isCluster() {
		return cl, nil
	}
	c, cur := ss.redisState()
	if c == nil {
		c = cl.(*redis.Client).EphemeralConn()
		ss.setRConn(c)
		ss.setRDB(0)
		cur = 0
	}
	if db != cur {
		if err := c.Select(ctx, db).Err(); err != nil {
			c.Close()
			ss.setRConn(nil)
			return nil, err
		}
		ss.setRDB(db)
	}
	return c, nil
}

// streamingRedis commands put the connection into a push state. Their first reply is a
// normal result; later pushes cannot be shown in a request/response console, so the
// session connection is discarded after one of these runs.
var streamingRedis = map[string]bool{"SUBSCRIBE": true, "PSUBSCRIBE": true, "SSUBSCRIBE": true, "MONITOR": true, "SYNC": true, "PSYNC": true}

func (ss *session) execRedis(ctx context.Context, req execReq) (execResp, error) {
	db := 0
	if len(req.NS) > 0 {
		db, _ = strconv.Atoi(req.NS[0])
	}
	stmts := chooseStatements(req, "redis", func(t string) []stmt {
		var out []stmt
		off := 0
		for i, line := range strings.SplitAfter(t, "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed != "" && !strings.HasPrefix(trimmed, "#") && !strings.HasPrefix(trimmed, "//") {
				out = append(out, stmt{Text: trimmed, Line: i + 1, Start: off, End: off + len(strings.TrimRight(line, "\r\n"))})
			}
			off += len(line)
		}
		return out
	})
	resp := execResp{Results: []result{}}
	c, err := ss.redisConn(ctx, db)
	if err != nil {
		return resp, err
	}
	type pending struct {
		st   stmt
		args []any
		cmd  *redis.Cmd
		err  string
	}
	var batch []*pending
	dirty := false
	for _, st := range stmts {
		p := &pending{st: st}
		args, err := redisArgs(st.Text)
		switch {
		case err != nil:
			p.err = "(error) ERR " + err.Error()
		case len(args) == 0:
			continue
		default:
			dirty = dirty || streamingRedis[strings.ToUpper(args[0])]
			for _, a := range args {
				p.args = append(p.args, a)
			}
		}
		batch = append(batch, p)
	}
	start := time.Now()
	pipe := c.Pipeline()
	for _, p := range batch {
		if p.err == "" {
			p.cmd = pipe.Do(ctx, p.args...)
		}
	}
	if _, err := pipe.Exec(ctx); err != nil && ctx.Err() != nil {
		ss.setRConn(nil)
	}
	ms := time.Since(start).Milliseconds()
	for _, p := range batch {
		r := result{Statement: p.st.Text, Line: p.st.Line, Ms: ms, HasReply: true}
		if p.err != "" {
			r.Error = p.err
		} else if err := p.cmd.Err(); err != nil && !errors.Is(err, redis.Nil) {
			r.Error = "(error) " + err.Error()
			if ctx.Err() != nil {
				r.Error = "Execution cancelled: connection closed, session state lost"
			}
			if strings.Contains(err.Error(), "closed") {
				ss.setRConn(nil)
			}
		} else {
			r.Reply = redisReply(p.cmd.Val())
			if strings.EqualFold(fmt.Sprint(p.args[0]), "SELECT") && len(p.args) > 1 {
				sel, _ := strconv.Atoi(fmt.Sprint(p.args[1]))
				ss.setRDB(sel)
			}
		}
		resp.Results = append(resp.Results, r)
	}
	if dirty {
		if rc, ok := c.(*redis.Conn); ok {
			rc.Close()
			ss.setRConn(nil)
		}
	}
	_, cur := ss.redisState()
	resp.NS = []string{strconv.Itoa(cur)}
	if ss.ds.isCluster() {
		resp.NS = []string{"0"}
	}
	return resp, nil
}

// redisReply maps RESP values to JSON: bulk → string, integer → number, nil → null, map → {"$map": [[k, v]]}.
func redisReply(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case string:
		return x
	case int64:
		return x
	case float64:
		return map[string]any{"$double": floatCell(x)}
	case bool:
		return x
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = redisReply(e)
		}
		return out
	case map[any]any:
		var pairs [][]any
		for k, e := range x {
			pairs = append(pairs, []any{redisReply(k), redisReply(e)})
		}
		sort.Slice(pairs, func(i, j int) bool { return fmt.Sprint(pairs[i][0]) < fmt.Sprint(pairs[j][0]) })
		return map[string]any{"$map": pairs}
	case map[string]any:
		var pairs [][]any
		for k, e := range x {
			pairs = append(pairs, []any{k, redisReply(e)})
		}
		sort.Slice(pairs, func(i, j int) bool { return fmt.Sprint(pairs[i][0]) < fmt.Sprint(pairs[j][0]) })
		return map[string]any{"$map": pairs}
	case error:
		return map[string]any{"$err": x.Error()}
	default:
		return fmt.Sprint(x)
	}
}

// redisArgs splits one redis-cli line: double quotes with escapes, single quotes literal.
func redisArgs(line string) ([]string, error) {
	var args []string
	rs := []rune(line)
	for i := 0; i < len(rs); {
		for i < len(rs) && unicode.IsSpace(rs[i]) {
			i++
		}
		if i >= len(rs) {
			break
		}
		var b strings.Builder
		switch rs[i] {
		case '"':
			i++
			closed := false
			for i < len(rs) {
				c := rs[i]
				if c == '\\' && i+1 < len(rs) {
					i++
					switch rs[i] {
					case 'n':
						b.WriteByte('\n')
					case 'r':
						b.WriteByte('\r')
					case 't':
						b.WriteByte('\t')
					case 'b':
						b.WriteByte('\b')
					case 'a':
						b.WriteByte('\a')
					case 'x':
						if i+2 < len(rs) {
							var v byte
							for _, h := range rs[i+1 : i+3] {
								v = v<<4 | hexVal(h)
							}
							b.WriteByte(v)
							i += 2
						}
					default:
						b.WriteRune(rs[i])
					}
					i++
					continue
				}
				if c == '"' {
					closed = true
					i++
					break
				}
				b.WriteRune(c)
				i++
			}
			if !closed {
				return nil, errors.New("unbalanced quotes")
			}
		case '\'':
			i++
			closed := false
			for i < len(rs) {
				if rs[i] == '\\' && i+1 < len(rs) && rs[i+1] == '\'' {
					b.WriteRune('\'')
					i += 2
					continue
				}
				if rs[i] == '\'' {
					closed = true
					i++
					break
				}
				b.WriteRune(rs[i])
				i++
			}
			if !closed {
				return nil, errors.New("unbalanced quotes")
			}
		default:
			for i < len(rs) && !unicode.IsSpace(rs[i]) {
				b.WriteRune(rs[i])
				i++
			}
		}
		args = append(args, b.String())
	}
	return args, nil
}

func hexVal(c rune) byte {
	switch {
	case c >= '0' && c <= '9':
		return byte(c - '0')
	case c >= 'a' && c <= 'f':
		return byte(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return byte(c-'A') + 10
	}
	return 0
}
