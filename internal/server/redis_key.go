package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

type redisKeyReq struct {
	DS     string `json:"ds"`
	DB     int    `json:"db"`
	Key    string `json:"key"`
	Cursor string `json:"cursor"`
	Match  string `json:"match"`
	Count  int    `json:"count"`
	Full   bool   `json:"full"`
}

func (s *server) handleRedisKey(w http.ResponseWriter, r *http.Request) {
	var req redisKeyReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil || d.Engine != "redis" {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	if req.Count <= 0 {
		req.Count = 500
	}
	if req.Match == "" {
		req.Match = "*"
	}
	ctx := r.Context()
	res := map[string]any{}
	err := d.withDB(ctx, req.DB, func(c redis.Cmdable) error {
		typ, err := c.Type(ctx, req.Key).Result()
		if err != nil {
			return err
		}
		if typ == "none" {
			return fmt.Errorf("key %q does not exist", req.Key)
		}
		res["type"] = typ
		res["ttl"] = ttlSeconds(c.PTTL(ctx, req.Key).Val())
		if enc, err := c.ObjectEncoding(ctx, req.Key).Result(); err == nil {
			res["encoding"] = enc
		}
		if mem, err := c.MemoryUsage(ctx, req.Key).Result(); err == nil {
			res["memory"] = mem
		}
		cur, _ := strconv.ParseUint(req.Cursor, 10, 64)
		var members [][]any
		next := "0"
		switch typ {
		case "string":
			n := c.StrLen(ctx, req.Key).Val()
			res["length"] = n
			if req.Full || n <= maxCell {
				res["value"] = c.Get(ctx, req.Key).Val()
			} else {
				res["value"] = c.GetRange(ctx, req.Key, 0, maxCell-1).Val()
				res["truncated"] = true
			}
			return nil
		case "hash":
			res["length"] = c.HLen(ctx, req.Key).Val()
			kv, c2, err := c.HScan(ctx, req.Key, cur, req.Match, int64(req.Count)).Result()
			if err != nil {
				return err
			}
			for i := 0; i+1 < len(kv); i += 2 {
				members = append(members, []any{kv[i], kv[i+1]})
			}
			next = strconv.FormatUint(c2, 10)
		case "set":
			res["length"] = c.SCard(ctx, req.Key).Val()
			ms, c2, err := c.SScan(ctx, req.Key, cur, req.Match, int64(req.Count)).Result()
			if err != nil {
				return err
			}
			for _, m := range ms {
				members = append(members, []any{m})
			}
			next = strconv.FormatUint(c2, 10)
		case "zset":
			res["length"] = c.ZCard(ctx, req.Key).Val()
			kv, c2, err := c.ZScan(ctx, req.Key, cur, req.Match, int64(req.Count)).Result()
			if err != nil {
				return err
			}
			for i := 0; i+1 < len(kv); i += 2 {
				score, _ := strconv.ParseFloat(kv[i+1], 64)
				members = append(members, []any{kv[i], floatCell(score)})
			}
			next = strconv.FormatUint(c2, 10)
		case "list":
			n := c.LLen(ctx, req.Key).Val()
			res["length"] = n
			start := int64(cur)
			vals, err := c.LRange(ctx, req.Key, start, start+int64(req.Count)-1).Result()
			if err != nil {
				return err
			}
			for i, v := range vals {
				members = append(members, []any{start + int64(i), v})
			}
			if end := start + int64(len(vals)); end < n {
				next = strconv.FormatInt(end, 10)
			}
		case "stream":
			res["length"] = c.XLen(ctx, req.Key).Val()
			start := "-"
			if req.Cursor != "" && req.Cursor != "0" {
				start = "(" + req.Cursor
			}
			msgs, err := c.XRangeN(ctx, req.Key, start, "+", int64(req.Count)).Result()
			if err != nil {
				return err
			}
			for _, m := range msgs {
				b, _ := json.Marshal(m.Values)
				members = append(members, []any{m.ID, string(b)})
			}
			if len(msgs) == req.Count {
				next = msgs[len(msgs)-1].ID
			}
		default:
			return fmt.Errorf("unsupported type %s (Redis modules are not supported)", typ)
		}
		if members == nil {
			members = [][]any{}
		}
		res["members"] = members
		res["cursor"] = next
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, res)
}

type redisOp struct {
	Op     string     `json:"op"`
	Field  string     `json:"field"`
	Value  string     `json:"value"`
	Old    string     `json:"old"`
	Index  int64      `json:"index"`
	Score  float64    `json:"score"`
	TTL    int64      `json:"ttl"`
	To     string     `json:"to"`
	Fields [][]string `json:"fields"`
}

func (s *server) handleRedisSubmit(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DS  string    `json:"ds"`
		DB  int       `json:"db"`
		Key string    `json:"key"`
		Ops []redisOp `json:"ops"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil || d.Engine != "redis" {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	ctx := r.Context()
	var cmds []string
	tomb := "__dbjack_deleted__" + strconv.FormatInt(time.Now().UnixNano(), 36)
	err := d.withDB(ctx, req.DB, func(c redis.Cmdable) error {
		// List edits are addressed by index: check the original value before writing.
		for _, o := range req.Ops {
			if o.Op != "lset" && o.Op != "lrem" {
				continue
			}
			if got, err := c.LIndex(ctx, req.Key, o.Index).Result(); err != nil || got != o.Old {
				return fmt.Errorf("list index %d no longer holds %q (found %q): reload and retry", o.Index, o.Old, got)
			}
		}
		_, err := c.TxPipelined(ctx, func(p redis.Pipeliner) error {
			k := req.Key
			for _, o := range req.Ops {
				switch o.Op {
				case "set":
					p.SetArgs(ctx, k, o.Value, redis.SetArgs{KeepTTL: true})
					cmds = append(cmds, "SET "+k+" … KEEPTTL")
				case "hset":
					if o.Old != "" && o.Old != o.Field {
						p.HDel(ctx, k, o.Old)
					}
					p.HSet(ctx, k, o.Field, o.Value)
					cmds = append(cmds, "HSET "+k+" "+o.Field)
				case "hdel":
					p.HDel(ctx, k, o.Field)
					cmds = append(cmds, "HDEL "+k+" "+o.Field)
				case "lset":
					p.LSet(ctx, k, o.Index, o.Value)
					cmds = append(cmds, fmt.Sprintf("LSET %s %d", k, o.Index))
				case "lrem":
					p.LSet(ctx, k, o.Index, tomb)
					p.LRem(ctx, k, 1, tomb)
					cmds = append(cmds, fmt.Sprintf("LREM %s (index %d)", k, o.Index))
				case "rpush":
					p.RPush(ctx, k, o.Value)
					cmds = append(cmds, "RPUSH "+k)
				case "sadd":
					if o.Old != "" && o.Old != o.Value {
						p.SRem(ctx, k, o.Old)
					}
					p.SAdd(ctx, k, o.Value)
					cmds = append(cmds, "SADD "+k+" "+o.Value)
				case "srem":
					p.SRem(ctx, k, o.Value)
					cmds = append(cmds, "SREM "+k+" "+o.Value)
				case "zadd":
					if o.Old != "" && o.Old != o.Value {
						p.ZRem(ctx, k, o.Old)
					}
					p.ZAdd(ctx, k, redis.Z{Score: o.Score, Member: o.Value})
					cmds = append(cmds, "ZADD "+k+" "+o.Value)
				case "zrem":
					p.ZRem(ctx, k, o.Value)
					cmds = append(cmds, "ZREM "+k+" "+o.Value)
				case "xadd":
					var vals []any
					for _, f := range o.Fields {
						if len(f) == 2 {
							vals = append(vals, f[0], f[1])
						}
					}
					p.XAdd(ctx, &redis.XAddArgs{Stream: k, Values: vals})
					cmds = append(cmds, "XADD "+k+" *")
				case "xdel":
					p.XDel(ctx, k, o.Value)
					cmds = append(cmds, "XDEL "+k+" "+o.Value)
				case "expire":
					if o.TTL < 0 {
						p.Persist(ctx, k)
						cmds = append(cmds, "PERSIST "+k)
					} else {
						p.Expire(ctx, k, time.Duration(o.TTL)*time.Second)
						cmds = append(cmds, fmt.Sprintf("EXPIRE %s %d", k, o.TTL))
					}
				case "rename":
					p.Rename(ctx, k, o.To)
					cmds = append(cmds, "RENAME "+k+" "+o.To)
				case "del":
					p.Del(ctx, k)
					cmds = append(cmds, "DEL "+k)
				default:
					return fmt.Errorf("unknown op %s", o.Op)
				}
			}
			return nil
		})
		return err
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]any{"statements": cmds})
}
