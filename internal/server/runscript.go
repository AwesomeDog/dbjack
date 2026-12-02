package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

func (s *server) handleRunScript(w http.ResponseWriter, r *http.Request) {
	var spec struct {
		DS       string   `json:"ds"`
		NS       []string `json:"ns"`
		OnError  string   `json:"onError"`
		SingleTx bool     `json:"singleTx"`
	}
	if err := json.Unmarshal([]byte(r.URL.Query().Get("spec")), &spec); err != nil {
		writeErr(w, err)
		return
	}
	d := s.byID[spec.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	ctx := r.Context()
	start := time.Now()
	type failure struct {
		Line      int    `json:"line"`
		Statement string `json:"statement"`
		Error     string `json:"error"`
	}
	var fails []failure
	var count int64
	var txOutcome string
	stop := spec.OnError != "continue"
	finish := func(err error) {
		res := map[string]any{"statements": count, "errors": fails, "ms": time.Since(start).Milliseconds()}
		if err != nil {
			res["error"] = err.Error()
		}
		if txOutcome != "" {
			res["txOutcome"] = txOutcome
		}
		writeJSON(w, res)
	}
	if d.Engine == "redis" {
		db := 0
		if len(spec.NS) > 0 {
			db, _ = strconv.Atoi(spec.NS[0])
		}
		err := d.withDB(ctx, db, func(c redis.Cmdable) error {
			sc := bufio.NewScanner(r.Body)
			sc.Buffer(make([]byte, 1<<20), 512<<20)
			line := 0
			type item struct {
				line int
				text string
				cmd  *redis.Cmd
			}
			var batch []item
			stopped := false
			flush := func() error {
				pipe := c.Pipeline()
				for i := range batch {
					args, err := redisArgs(batch[i].text)
					if err != nil {
						fails = append(fails, failure{batch[i].line, batch[i].text, "(error) ERR " + err.Error()})
						stopped = true
						continue
					}
					if len(args) == 0 {
						continue
					}
					if blockedRedis[strings.ToUpper(args[0])] {
						fails = append(fails, failure{batch[i].line, batch[i].text, "(error) " + strings.ToUpper(args[0]) + " is not supported in the console"})
						stopped = true
						continue
					}
					a := make([]any, len(args))
					for j, s := range args {
						a[j] = s
					}
					batch[i].cmd = pipe.Do(ctx, a...)
				}
				pipe.Exec(ctx)
				for _, it := range batch {
					count++
					if it.cmd != nil && it.cmd.Err() != nil && !errors.Is(it.cmd.Err(), redis.Nil) {
						fails = append(fails, failure{it.line, it.text, it.cmd.Err().Error()})
						stopped = true
					}
				}
				batch = batch[:0]
				return ctx.Err()
			}
			for sc.Scan() {
				line++
				t := strings.TrimSpace(sc.Text())
				if t == "" || strings.HasPrefix(t, "#") {
					continue
				}
				batch = append(batch, item{line: line, text: t})
				if len(batch) >= 1000 {
					if err := flush(); err != nil {
						return err
					}
					if stopped && stop {
						break
					}
				}
			}
			if err := sc.Err(); err != nil {
				return err
			}
			if len(batch) > 0 {
				if err := flush(); err != nil {
					return err
				}
			}
			if stopped && stop {
				return errors.New("stopped on error")
			}
			return nil
		})
		finish(err)
		return
	}
	if d.Engine == "mongodb" {
		finish(errors.New("Run Script is available for SQL data sources and Redis"))
		return
	}
	p, err := d.pool(ctx, dbKey(d.Engine, spec.NS))
	if err != nil {
		finish(err)
		return
	}
	conn, err := p.Conn(ctx)
	if err != nil {
		finish(err)
		return
	}
	defer conn.Close()
	ss := &session{ds: d, conns: map[string]*sqlConn{}}
	sc := &sqlConn{Conn: conn, mode: "auto"}
	ss.conns[dbKey(d.Engine, spec.NS)] = sc
	if _, err := ss.applyNS(ctx, spec.NS); err != nil {
		finish(err)
		return
	}
	if spec.SingleTx {
		if err := sc.beginTx(ctx, d.Engine); err != nil {
			finish(err)
			return
		}
	}
	sp := newSplitter(r.Body, d.Engine)
	var runErr error
	for {
		st, err := sp.next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			runErr = err
			break
		}
		count++
		var execErr error
		if queryWords[firstWord(st.Text)] || d.Engine == "elasticsearch" {
			rows, err := conn.QueryContext(ctx, st.Text)
			if err == nil {
				for rows.Next() {
				}
				err = rows.Err()
				rows.Close()
			}
			execErr = err
		} else {
			_, execErr = conn.ExecContext(ctx, st.Text)
		}
		if execErr != nil {
			msg, line := sqlError(execErr, st)
			preview := st.Text
			if len(preview) > 300 {
				preview = preview[:300] + "…"
			}
			fails = append(fails, failure{line, preview, msg})
			if stop || ctx.Err() != nil {
				runErr = errors.New("stopped on error")
				break
			}
		}
	}
	if spec.SingleTx {
		if runErr != nil || len(fails) > 0 {
			if err := sc.endTx(context.Background(), d.Engine, false); err != nil {
				txOutcome = "unknown"
			} else {
				txOutcome = "rolledback"
			}
		} else if err := sc.endTx(ctx, d.Engine, true); err != nil {
			runErr = err
			txOutcome = "unknown"
		} else {
			txOutcome = "committed"
		}
	}
	finish(runErr)
}
