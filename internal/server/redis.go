package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// redisClient connects to a standalone server, or to a whole cluster when the URI points at a cluster node.
func (d *dataSource) redisClient(ctx context.Context) (redis.UniversalClient, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.redis != nil {
		return d.redis, nil
	}
	u := *d.uri
	q := u.Query()
	master := q.Get("master")
	sentinels := q["sentinel"]
	if master != "" || len(sentinels) > 0 {
		if master == "" {
			return nil, errors.New("redis: sentinel URI requires master=<name>")
		}
		q.Del("master")
		q.Del("sentinel")
		u.RawQuery = q.Encode() // ParseURL rejects unknown options
		o, err := redis.ParseURL(u.String())
		if err != nil {
			return nil, err
		}
		c := redis.NewFailoverClient(&redis.FailoverOptions{
			MasterName:            master,
			SentinelAddrs:         append([]string{o.Addr}, sentinels...),
			Username:              o.Username,
			Password:              o.Password,
			SentinelUsername:      o.Username,
			SentinelPassword:      o.Password,
			TLSConfig:             o.TLSConfig,
			ReadTimeout:           -1,
			ContextTimeoutEnabled: true,
		})
		// PING proves sentinel discovery, master reachability, and auth before caching.
		if err := c.Ping(ctx).Err(); err != nil {
			c.Close()
			return nil, err
		}
		d.redis = c
		return c, nil
	}
	o, err := redis.ParseURL(d.raw)
	if err != nil {
		return nil, err
	}
	o.DB = 0
	o.ReadTimeout, o.ContextTimeoutEnabled = -1, true // no statement timeout; Stop closes the connection
	c := redis.NewClient(o)
	// PING separates connectivity / auth errors from the INFO probe below.
	if err := c.Ping(ctx).Err(); err != nil {
		c.Close()
		return nil, err
	}
	// INFO may be denied by ACL; an unreadable cluster section means standalone,
	// not an unusable data source.
	if info, err := c.Info(ctx, "cluster").Result(); err == nil && infoField(info, "cluster_enabled") == "1" {
		c.Close()
		d.redis = redis.NewClusterClient(&redis.ClusterOptions{Addrs: []string{o.Addr}, Username: o.Username, Password: o.Password, TLSConfig: o.TLSConfig, ReadTimeout: -1, ContextTimeoutEnabled: true})
		d.cluster = true
		return d.redis, nil
	}
	d.redis = c
	return c, nil
}

// isCluster reads the flag cached by redisClient; callers must not hold d.mu.
func (d *dataSource) isCluster() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.cluster
}

// withDB runs fn on a connection selected to db (cluster: the cluster client, db 0 only).
func (d *dataSource) withDB(ctx context.Context, db int, fn func(c redis.Cmdable) error) error {
	cl, err := d.redisClient(ctx)
	if err != nil {
		return err
	}
	if d.isCluster() {
		if db != 0 {
			return errors.New("Redis Cluster only has db 0")
		}
		return fn(cl)
	}
	conn := cl.(*redis.Client).EphemeralConn()
	defer conn.Close()
	if err := conn.Select(ctx, db).Err(); err != nil {
		return err
	}
	return fn(conn)
}

func (d *dataSource) redisChildren(ctx context.Context, req nodeReq) ([]node, error) {
	if req.Kind != "datasource" {
		return nil, nil
	}
	cl, err := d.redisClient(ctx)
	if err != nil {
		return nil, err
	}
	if d.isCluster() {
		n, err := cl.DBSize(ctx).Result()
		if err != nil {
			return nil, err
		}
		return []node{{Kind: "redisdb", Name: "db0", NS: []string{"0"}, Detail: fmt.Sprintf("%d keys", n)}}, nil
	}
	count := 16
	if v, err := cl.ConfigGet(ctx, "databases").Result(); err == nil {
		if n, err := strconv.Atoi(v["databases"]); err == nil && n > 0 {
			count = n
		}
	}
	keys := map[string]string{}
	if info, err := cl.Info(ctx, "keyspace").Result(); err == nil {
		for _, line := range strings.Split(info, "\n") {
			line = strings.TrimSpace(line)
			if db, rest, ok := strings.Cut(line, ":"); ok && strings.HasPrefix(db, "db") {
				k, _, _ := strings.Cut(rest, ",")
				keys[strings.TrimPrefix(db, "db")] = strings.TrimPrefix(k, "keys=")
			}
		}
	}
	var out []node
	for i := 0; i < count; i++ {
		s := strconv.Itoa(i)
		n := node{Kind: "redisdb", Name: "db" + s, NS: []string{s}}
		if k := keys[s]; k != "" {
			n.Detail = k + " keys"
		}
		out = append(out, n)
	}
	return out, nil
}

type redisKey struct {
	Key  string `json:"key"`
	Type string `json:"type"`
	TTL  int64  `json:"ttl"`
}

func (s *server) handleRedisScan(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DS     string `json:"ds"`
		DB     int    `json:"db"`
		Cursor string `json:"cursor"`
		Match  string `json:"match"`
		Count  int    `json:"count"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil || d.Engine != "redis" {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	if req.Count <= 0 {
		req.Count = 1000
	}
	if req.Match == "" {
		req.Match = "*"
	}
	ctx := r.Context()
	var keys []string
	next := "0"
	scanOne := func(c redis.Cmdable, cursor uint64) (uint64, error) {
		for i := 0; i < 50 && len(keys) < req.Count; i++ {
			ks, cur, err := c.Scan(ctx, cursor, req.Match, int64(req.Count)).Result()
			if err != nil {
				return 0, err
			}
			keys = append(keys, ks...)
			cursor = cur
			if cur == 0 {
				break
			}
		}
		return cursor, nil
	}
	err := d.withDB(ctx, req.DB, func(c redis.Cmdable) error {
		if cc, ok := c.(*redis.ClusterClient); ok {
			// Cursor "node:cursor" walks masters one by one.
			var masters []*redis.Client
			cc.ForEachMaster(ctx, func(ctx context.Context, m *redis.Client) error {
				masters = append(masters, m)
				return nil
			})
			sort.Slice(masters, func(i, j int) bool { return masters[i].Options().Addr < masters[j].Options().Addr })
			node, cur := 0, uint64(0)
			if a, b, ok := strings.Cut(req.Cursor, ":"); ok {
				node, _ = strconv.Atoi(a)
				cur, _ = strconv.ParseUint(b, 10, 64)
			}
			for node < len(masters) && len(keys) < req.Count {
				c2, err := scanOne(masters[node], cur)
				if err != nil {
					return err
				}
				cur = c2
				if cur == 0 {
					node++
				}
			}
			if node < len(masters) {
				next = fmt.Sprintf("%d:%d", node, cur)
			}
			return nil
		}
		cur, _ := strconv.ParseUint(req.Cursor, 10, 64)
		c2, err := scanOne(c, cur)
		next = strconv.FormatUint(c2, 10)
		return err
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	out := make([]redisKey, len(keys))
	err = d.withDB(ctx, req.DB, func(c redis.Cmdable) error {
		pipe := c.Pipeline()
		types := make([]*redis.StatusCmd, len(keys))
		ttls := make([]*redis.DurationCmd, len(keys))
		for i, k := range keys {
			types[i] = pipe.Type(ctx, k)
			ttls[i] = pipe.PTTL(ctx, k)
		}
		if len(keys) > 0 {
			pipe.Exec(ctx)
		}
		for i, k := range keys {
			out[i] = redisKey{Key: k, Type: types[i].Val(), TTL: ttlSeconds(ttls[i].Val())}
		}
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]any{"cursor": next, "keys": out})
}

func ttlSeconds(d time.Duration) int64 {
	if d < 0 {
		return int64(d / time.Nanosecond) // -1 no expiry, -2 missing
	}
	return int64((d + time.Second - 1) / time.Second)
}

func infoField(info, key string) string {
	for _, line := range strings.Split(info, "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), key+":"); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
