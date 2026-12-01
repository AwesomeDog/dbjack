package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"
)

func redisQuote(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\n\r\"'\\") && utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"' || c == '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		case c == '\n':
			b.WriteString("\\n")
		case c == '\r':
			b.WriteString("\\r")
		case c == '\t':
			b.WriteString("\\t")
		case c < 0x20 || c >= 0x7f:
			fmt.Fprintf(&b, "\\x%02x", c)
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func (d *dataSource) redisKeys(ctx context.Context, c redis.Cmdable, patterns []string, fn func(key string) error) error {
	if len(patterns) == 0 {
		patterns = []string{"*"}
	}
	for _, pat := range patterns {
		if !strings.ContainsAny(pat, "*?[") {
			if n, _ := c.Exists(ctx, pat).Result(); n == 1 {
				if err := fn(pat); err != nil {
					return err
				}
			}
			continue
		}
		var cursor uint64
		for {
			keys, cur, err := c.Scan(ctx, cursor, pat, 1000).Result()
			if err != nil {
				return err
			}
			for _, k := range keys {
				if err := fn(k); err != nil {
					return err
				}
			}
			if cursor = cur; cursor == 0 {
				break
			}
		}
	}
	return nil
}

func (d *dataSource) exportRedis(ctx context.Context, w io.Writer, spec exportSpec, patterns []string) error {
	db := 0
	if len(spec.NS) > 0 {
		db, _ = strconv.Atoi(nsAt(spec.NS, 0))
	}
	bw := bufio.NewWriter(w)
	defer bw.Flush()
	first := true
	if spec.Format == "json" {
		bw.WriteString("[\n")
	}
	err := d.withDB(ctx, db, func(c redis.Cmdable) error {
		return d.redisKeys(ctx, c, patterns, func(k string) error {
			typ := c.Type(ctx, k).Val()
			ttl := c.PTTL(ctx, k).Val()
			var cmds []string
			var value any
			qk := redisQuote(k)
			switch typ {
			case "string":
				v := c.Get(ctx, k).Val()
				value = v
				cmds = append(cmds, "SET "+qk+" "+redisQuote(v))
			case "hash":
				m := c.HGetAll(ctx, k).Val()
				value = m
				fields := make([]string, 0, len(m))
				for f := range m {
					fields = append(fields, f)
				}
				sort.Strings(fields)
				line := "HSET " + qk
				for _, f := range fields {
					line += " " + redisQuote(f) + " " + redisQuote(m[f])
				}
				cmds = append(cmds, line)
			case "list":
				vals := c.LRange(ctx, k, 0, -1).Val()
				value = vals
				line := "RPUSH " + qk
				for _, v := range vals {
					line += " " + redisQuote(v)
				}
				cmds = append(cmds, line)
			case "set":
				vals := c.SMembers(ctx, k).Val()
				sort.Strings(vals)
				value = vals
				line := "SADD " + qk
				for _, v := range vals {
					line += " " + redisQuote(v)
				}
				cmds = append(cmds, line)
			case "zset":
				zs := c.ZRangeWithScores(ctx, k, 0, -1).Val()
				pairs := [][]any{}
				line := "ZADD " + qk
				for _, z := range zs {
					m := fmt.Sprint(z.Member)
					pairs = append(pairs, []any{m, z.Score})
					line += " " + strconv.FormatFloat(z.Score, 'g', -1, 64) + " " + redisQuote(m)
				}
				value = pairs
				cmds = append(cmds, line)
			case "stream":
				msgs := c.XRange(ctx, k, "-", "+").Val()
				entries := []any{}
				for _, m := range msgs {
					fields := make([]string, 0, len(m.Values))
					for f := range m.Values {
						fields = append(fields, f)
					}
					sort.Strings(fields)
					line := "XADD " + qk + " " + m.ID
					for _, f := range fields {
						line += " " + redisQuote(f) + " " + redisQuote(fmt.Sprint(m.Values[f]))
					}
					cmds = append(cmds, line)
					entries = append(entries, map[string]any{"id": m.ID, "fields": m.Values})
				}
				value = entries
			default:
				return nil
			}
			if ttl > 0 {
				cmds = append(cmds, fmt.Sprintf("PEXPIRE %s %d", qk, ttl.Milliseconds()))
			}
			if spec.Format == "json" {
				b, _ := json.Marshal(map[string]any{"key": k, "type": typ, "ttl": ttlSeconds(ttl), "value": value})
				if !first {
					bw.WriteString(",\n")
				}
				first = false
				_, err := bw.Write(b)
				return err
			}
			_, err := bw.WriteString(strings.Join(cmds, "\n") + "\n")
			return err
		})
	})
	if spec.Format == "json" {
		bw.WriteString("\n]\n")
	}
	return err
}
