package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/twmb/franz-go/pkg/kgo"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// Source is a configured data source plus where it came from (shown in the Data Sources dialog).
type Source struct {
	Name, URI, Color string
	Origin           string
}

type dataSource struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Color     string `json:"color,omitempty"`
	Engine    string `json:"engine"`
	Host      string `json:"host"`
	Display   string `json:"display"`
	Origin    string `json:"source"`
	DefaultNS string `json:"defaultNamespace,omitempty"`

	uri *url.URL
	raw string

	infoCache sync.Map // table metadata key -> cachedInfo

	mu      sync.Mutex
	pools   map[string]*sql.DB // SQL engines; key = database ("" = URI default)
	flavor  string             // "mariadb" for MariaDB
	version string
	pgTypes sync.Map // oid -> type name
	mongo   *mongo.Client
	redis   redis.UniversalClient
	cluster bool

	es        *http.Client // Elasticsearch
	esCluster string

	kafka *kgo.Client // Kafka metadata / admin
}

var (
	nameRe  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	colors  = map[string]bool{"red": true, "orange": true, "yellow": true, "green": true, "blue": true, "purple": true}
	engines = map[string]string{
		"mysql": "mysql", "postgres": "postgres", "postgresql": "postgres", "file": "sqlite",
		"mongodb": "mongodb", "mongodb+srv": "mongodb", "redis": "redis", "rediss": "redis",
		"sqlserver": "sqlserver", "oracle": "oracle", "http": "elasticsearch", "https": "elasticsearch",
		"kafka": "kafka",
	}
)

// NormalizeBasePath applies the base_path rules: leading "/", no trailing "/".
func NormalizeBasePath(p string) (string, error) {
	if p == "" {
		p = "/"
	}
	if !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("base_path %q must start with /", p)
	}
	return strings.TrimRight(p, "/"), nil
}

// Mask hides the password of a URI.
func Mask(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "<invalid uri>"
	}
	return mask(u)
}

// secretParam matches URI parameters that may carry credentials (PG password=, Mongo authMechanismProperties=…).
var secretParam = regexp.MustCompile(`(?i)pass|secret|token|authmechanismproperties|api_?key`)

func mask(u *url.URL) string {
	c := *u
	if c.User != nil {
		if _, has := c.User.Password(); has {
			c.User = url.UserPassword(c.User.Username(), "xxx")
		}
	}
	params := strings.Split(c.RawQuery, "&")
	for i, p := range params {
		if k, _, ok := strings.Cut(p, "="); ok && secretParam.MatchString(k) {
			params[i] = k + "=***"
		}
	}
	c.RawQuery = strings.Join(params, "&")
	return strings.Replace(c.String(), ":xxx@", ":***@", 1)
}

func filePath(u *url.URL) string {
	if u.Opaque != "" {
		return u.Opaque
	}
	return u.Path
}

// Resolve validates sources and assigns short ids; duplicate URIs / ids are an error.
func Resolve(in []Source) ([]*dataSource, error) {
	out := make([]*dataSource, 0, len(in))
	seen := map[string]Source{}
	for _, s := range in {
		if s.Name != "" && !nameRe.MatchString(s.Name) {
			return nil, fmt.Errorf("%s: name %q must match [A-Za-z0-9_-]{1,64}", s.Origin, s.Name)
		}
		if s.Color != "" && !colors[s.Color] {
			return nil, fmt.Errorf("%s: color %q must be one of red, orange, yellow, green, blue, purple", s.Origin, s.Color)
		}
		u, err := url.Parse(s.URI)
		if err != nil || s.URI == "" {
			return nil, fmt.Errorf("%s: invalid uri %q", s.Origin, Mask(s.URI))
		}
		engine, ok := engines[u.Scheme]
		if !ok {
			return nil, fmt.Errorf("%s: unsupported uri scheme %q (want mysql, postgres, postgresql, file, mongodb, mongodb+srv, redis, rediss, sqlserver, oracle, http, https, kafka)", s.Origin, u.Scheme)
		}
		sum := sha256.Sum256([]byte(s.URI))
		id := hex.EncodeToString(sum[:])[:8]
		if prev, dup := seen[id]; dup {
			return nil, fmt.Errorf("duplicate data source (id %s):\n  %s: %s\n  %s: %s", id, prev.Origin, Mask(prev.URI), s.Origin, Mask(s.URI))
		}
		seen[id] = s
		d := &dataSource{ID: id, Name: s.Name, Color: s.Color, Engine: engine, Display: mask(u), Origin: s.Origin, uri: u, raw: s.URI, pools: map[string]*sql.DB{}}
		switch engine {
		case "sqlite":
			d.Host = filepath.Base(strings.SplitN(filePath(u), "?", 2)[0])
		case "redis":
			d.Host = u.Host
			d.DefaultNS = strings.TrimPrefix(u.Path, "/")
			if d.DefaultNS == "" {
				d.DefaultNS = "0"
			}
		case "sqlserver":
			d.Host = u.Host
			d.DefaultNS = u.Query().Get("database")
		case "oracle":
			d.Host = u.Host
			d.DefaultNS = strings.ToUpper(u.User.Username())
		default:
			d.Host = u.Host
			d.DefaultNS = strings.TrimPrefix(u.Path, "/")
		}
		out = append(out, d)
	}
	return out, nil
}

func (s *server) handleTest(w http.ResponseWriter, r *http.Request) {
	d := s.byID[r.PathValue("id")]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	version, err := d.ping(ctx)
	res := map[string]any{"ok": err == nil, "ms": time.Since(start).Milliseconds()}
	if err != nil {
		res["message"] = err.Error()
	} else {
		res["message"] = version
	}
	writeJSON(w, res)
}

func (d *dataSource) ping(ctx context.Context) (string, error) {
	switch d.Engine {
	case "mongodb":
		c, err := d.mongoClient()
		if err != nil {
			return "", err
		}
		// ping proves connectivity / auth; buildInfo only supplies the version and may be blocked.
		if err := c.Database("admin").RunCommand(ctx, map[string]int{"ping": 1}).Err(); err != nil {
			return "", err
		}
		var res struct {
			Version string `bson:"version"`
		}
		if err := c.Database("admin").RunCommand(ctx, map[string]int{"buildInfo": 1}).Decode(&res); err != nil {
			return "MongoDB (version unavailable: " + err.Error() + ")", nil
		}
		return "MongoDB " + res.Version, nil
	case "redis":
		c, err := d.redisClient(ctx)
		if err != nil {
			return "", err
		}
		if err := c.Ping(ctx).Err(); err != nil {
			return "", err
		}
		info, err := c.Info(ctx, "server").Result()
		if err != nil {
			return "Redis (version unavailable: " + err.Error() + ")", nil
		}
		v := infoField(info, "redis_version")
		if d.isCluster() {
			return "Redis " + v + " (cluster)", nil
		}
		return "Redis " + v + " (" + infoField(info, "redis_mode") + ")", nil
	case "kafka":
		return d.kafkaPing(ctx)
	default:
		db, err := d.pool(ctx, "")
		if err != nil {
			return "", err
		}
		if err := db.PingContext(ctx); err != nil {
			return "", err
		}
		v, err := d.serverVersion(ctx)
		if err == nil {
			return v, nil
		}
		// ES has no driver Pinger: GET / is the only reachability check, so it must stay fatal.
		if d.Engine == "elasticsearch" {
			return "", err
		}
		return "Connected (version unavailable: " + err.Error() + ")", nil
	}
}
