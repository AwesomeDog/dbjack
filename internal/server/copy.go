package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/redis/go-redis/v9"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type copySpec struct {
	DS       string   `json:"ds"`
	NS       []string `json:"ns"`
	Objects  []string `json:"objects"`
	Target   string   `json:"target"`
	TargetNS []string `json:"targetNs"`
	Mode     string   `json:"mode"` // both | structure
	Mapping  []struct {
		Source string `json:"source"`
		Target string `json:"target"`
	} `json:"mapping"`
}

func (s *server) handleCopy(w http.ResponseWriter, r *http.Request) {
	var spec copySpec
	if !readJSON(w, r, &spec) {
		return
	}
	src, dst := s.byID[spec.DS], s.byID[spec.Target]
	if src == nil || dst == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	if src.Engine != dst.Engine {
		writeErr(w, errors.New("Copy Table to requires data sources of the same engine"))
		return
	}
	nsID := func(ns []string) string {
		if src.Engine == "sqlite" && (len(ns) == 0 || nsAt(ns, 0) == "main") {
			return "main"
		}
		return strings.Join(ns, "/")
	}
	if spec.DS == spec.Target && nsID(spec.NS) == nsID(spec.TargetNS) {
		writeErr(w, errors.New("Copy Table to requires a different namespace or data source"))
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	flusher, _ := w.(http.Flusher)
	enc := json.NewEncoder(w)
	progress := func(ev map[string]any) {
		enc.Encode(ev)
		if flusher != nil {
			flusher.Flush()
		}
	}
	ctx := r.Context()
	var err error
	switch src.Engine {
	case "mongodb":
		err = copyMongo(ctx, src, dst, spec, progress)
	case "redis":
		err = copyRedis(ctx, src, dst, spec, progress)
	default:
		err = copySQL(ctx, src, dst, spec, progress)
	}
	if err != nil {
		progress(map[string]any{"error": err.Error()})
		return
	}
	progress(map[string]any{"done": true})
}

var fkStmtRe = regexp.MustCompile(`(?is)^ALTER TABLE .* FOREIGN KEY|^CREATE (OR (REPLACE|ALTER) )?((NON)?EDITIONABLE )?TRIGGER|^ALTER TRIGGER`)

// depStmtRe matches the per-table dependency DDL that pgTableDDL inlines.
var depStmtRe = regexp.MustCompile(`(?i)^CREATE (TYPE|SEQUENCE|DOMAIN)\b`)

func copySQL(ctx context.Context, src, dst *dataSource, spec copySpec, progress func(map[string]any)) error {
	if len(spec.Mapping) > 0 && len(spec.Objects) != 1 {
		return errors.New("column mapping supports a single source table")
	}
	sp, err := src.pool(ctx, dbKey(src.Engine, spec.NS))
	if err != nil {
		return err
	}
	dp, err := dst.pool(ctx, dbKey(dst.Engine, spec.TargetNS))
	if err != nil {
		return err
	}
	conn, err := dp.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	tss := &session{ds: dst, conns: map[string]*sqlConn{dbKey(dst.Engine, spec.TargetNS): {Conn: conn, mode: "auto"}}}
	if _, err := tss.applyNS(ctx, spec.TargetNS); err != nil {
		return err
	}
	if dst.Engine == "mysql" {
		conn.ExecContext(ctx, "SET FOREIGN_KEY_CHECKS = 0")
		defer conn.ExecContext(context.Background(), "SET FOREIGN_KEY_CHECKS = 1")
	}
	var deferred []string
	seenDeps := map[string]bool{}
	for _, obj := range spec.Objects {
		info, err := src.tableInfo(ctx, spec.NS, obj)
		if err != nil {
			return err
		}
		exists := false
		if ti, err := dst.tableInfo(ctx, spec.TargetNS, obj); err == nil && ti != nil && len(ti.Columns) > 0 {
			exists = true
		}
		if len(spec.Mapping) > 0 && !exists {
			return fmt.Errorf("%s: column mapping requires an existing target table", obj)
		}
		if !exists {
			var ddl string
			switch src.Engine {
			case "postgres", "sqlserver":
				target := nsAt(spec.TargetNS, 1)
				ddl, err = src.ddl(ctx, spec.NS, "table", obj, &target)
			case "oracle":
				target := nsAt(spec.TargetNS, 0)
				ddl, err = src.ddl(ctx, spec.NS, "table", obj, &target)
			default:
				ddl, err = src.ddl(ctx, spec.NS, "table", obj, nil)
			}
			if err != nil {
				return err
			}
			for _, st := range splitAll(ddl, src.Engine) {
				if fkStmtRe.MatchString(st.Text) {
					deferred = append(deferred, st.Text)
					continue
				}
				dep := depStmtRe.MatchString(st.Text)
				if dep && seenDeps[st.Text] {
					continue
				}
				if _, err := conn.ExecContext(ctx, st.Text); err != nil {
					var pgErr *pgconn.PgError
					if dep && errors.As(err, &pgErr) && (pgErr.Code == "42710" || pgErr.Code == "42P07") {
						progress(map[string]any{"warning": fmt.Sprintf("%s: dependency already exists in target, reused without verifying its definition: %s", obj, err)})
					} else {
						return fmt.Errorf("%s: create: %w", obj, err)
					}
				}
				if dep {
					seenDeps[st.Text] = true
				}
			}
			progress(map[string]any{"object": obj, "created": true})
		} else if spec.Mode == "structure" {
			progress(map[string]any{"object": obj, "skipped": "exists"})
		}
		if spec.Mode == "structure" {
			continue
		}
		var cols, targetCols []string
		if len(spec.Mapping) > 0 {
			for _, m := range spec.Mapping {
				if m.Source != "" && m.Target != "" {
					cols = append(cols, m.Source)
					targetCols = append(targetCols, m.Target)
				}
			}
			if len(cols) == 0 {
				return fmt.Errorf("%s: no columns mapped", obj)
			}
		} else {
			for _, c := range info.Columns {
				if c.Generated || strings.Contains(strings.ToUpper(c.Extra), "GENERATED") {
					continue
				}
				cols = append(cols, c.Name)
				targetCols = append(targetCols, c.Name)
			}
		}
		targetOf := func(name string) string {
			if i := slices.Index(cols, name); i >= 0 {
				return targetCols[i]
			}
			return ""
		}
		srcQCols := make([]string, len(cols))
		dstQCols := make([]string, len(cols))
		colTypes := make([]string, len(cols))
		for i, c := range cols {
			srcQCols[i] = quoteIdent(src.Engine, c)
			dstQCols[i] = quoteIdent(dst.Engine, targetCols[i])
			for _, ic := range info.Columns {
				if ic.Name == c {
					colTypes[i] = ic.Type
				}
			}
		}
		rows, err := sp.QueryContext(ctx, "SELECT "+strings.Join(srcQCols, ", ")+" FROM "+fullName(src.Engine, spec.NS, obj))
		if err != nil {
			return err
		}
		tq := qualified(dst.Engine, spec.TargetNS, obj)
		into := tq + " (" + strings.Join(dstQCols, ", ") + ")"
		if dst.Engine == "postgres" {
			into += " OVERRIDING SYSTEM VALUE"
		}
		// Identity columns take the copied values; the generators move past them afterwards.
		var after []string
		for _, c := range info.Columns {
			switch {
			case c.Identity == "" || targetOf(c.Name) == "":
			case dst.Engine == "sqlserver" && len(after) == 0:
				conn.ExecContext(ctx, "SET IDENTITY_INSERT "+tq+" ON")
				after = append(after, "SET IDENTITY_INSERT "+tq+" OFF")
			case dst.Engine == "oracle":
				gen := map[string]string{"a": "ALWAYS", "d": "BY DEFAULT"}[c.Identity]
				qc := quoteIdent("oracle", targetOf(c.Name))
				conn.ExecContext(ctx, "ALTER TABLE "+tq+" MODIFY ("+qc+" GENERATED BY DEFAULT AS IDENTITY)")
				after = append(after, "ALTER TABLE "+tq+" MODIFY ("+qc+" GENERATED "+gen+" AS IDENTITY (START WITH LIMIT VALUE))")
			}
		}
		per := max(1, min(500, maxParams(dst.Engine)/max(1, len(cols))))
		var n int64
		var batch [][]any
		flush := func() error {
			if len(batch) == 0 {
				return nil
			}
			sqlText, args := insertRows(dst.Engine, into, batch)
			var err error
			if dst.Engine == "postgres" {
				err = conn.Raw(func(dc any) error {
					_, err := dc.(*stdlib.Conn).Conn().Exec(ctx, sqlText, args...)
					return err
				})
			} else {
				_, err = conn.ExecContext(ctx, sqlText, args...)
			}
			if err != nil {
				return err
			}
			n += int64(len(batch))
			batch = batch[:0]
			progress(map[string]any{"object": obj, "rows": n})
			return nil
		}
		for rows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				rows.Close()
				return err
			}
			for i, v := range vals {
				if t, ok := v.(time.Time); ok && (src.Engine == "mysql" || src.Engine == "sqlite") {
					vals[i] = t.Format("2006-01-02 15:04:05.999999")
				}
				if b, ok := v.([]byte); ok && src.Engine == "sqlserver" && !binaryType(strings.ToUpper(colTypes[i])) && !strings.EqualFold(colTypes[i], "uniqueidentifier") {
					vals[i] = string(b) // decimal, money… arrive as text bytes
				}
				if b, ok := v.([]byte); ok && src.Engine == "postgres" && colTypes[i] != "bytea" {
					vals[i] = string(b) // json, arrays… arrive as text bytes
				}
			}
			batch = append(batch, vals)
			if len(batch) >= per {
				if err := flush(); err != nil {
					rows.Close()
					return fmt.Errorf("%s: %w", obj, err)
				}
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if err := flush(); err != nil {
			return fmt.Errorf("%s: %w", obj, err)
		}
		for _, s := range after {
			if _, err := conn.ExecContext(ctx, s); err != nil {
				progress(map[string]any{"warning": err.Error()})
			}
		}
		if dst.Engine == "postgres" {
			// Move sequences past the copied ids.
			for _, c := range info.Columns {
				tn := targetOf(c.Name)
				if tn != "" && (c.Identity != "" || strings.HasPrefix(c.Default, "nextval(")) {
					conn.ExecContext(ctx, fmt.Sprintf("SELECT setval(pg_get_serial_sequence(%s, %s), coalesce(max(%s), 1), max(%s) IS NOT NULL) FROM %s",
						sqlLiteral("postgres", tq), sqlLiteral("postgres", tn), quoteIdent("postgres", tn), quoteIdent("postgres", tn), tq))
				}
			}
		}
		progress(map[string]any{"object": obj, "rows": n, "finished": true})
	}
	for _, st := range deferred {
		if _, err := conn.ExecContext(ctx, st); err != nil {
			progress(map[string]any{"warning": err.Error()})
		}
	}
	return nil
}

func copyMongo(ctx context.Context, src, dst *dataSource, spec copySpec, progress func(map[string]any)) error {
	sc, err := src.mongoClient()
	if err != nil {
		return err
	}
	dc, err := dst.mongoClient()
	if err != nil {
		return err
	}
	for _, obj := range spec.Objects {
		from := sc.Database(nsAt(spec.NS, 0)).Collection(obj)
		db := dc.Database(nsAt(spec.TargetNS, 0))
		to := db.Collection(obj)
		if err := db.CreateCollection(ctx, obj); err != nil {
			var cmdErr mongo.CommandError
			if !errors.As(err, &cmdErr) || (cmdErr.Code != 48 && cmdErr.Name != "NamespaceExists") {
				progress(map[string]any{"warning": fmt.Sprintf("%s: create collection: %s", obj, err)})
			}
		}
		// Replay the raw index specs: ListSpecifications drops TTL, partial filters,
		// collation, hidden, weights and the rest of the index options.
		if icur, err := from.Indexes().List(ctx); err != nil {
			progress(map[string]any{"warning": fmt.Sprintf("%s: list indexes: %s", obj, err)})
		} else {
			for icur.Next(ctx) {
				var doc bson.D
				if err := bson.Unmarshal([]byte(icur.Current), &doc); err != nil {
					progress(map[string]any{"warning": fmt.Sprintf("%s: decode index: %s", obj, err)})
					continue
				}
				var idx bson.D
				primary := false
				for _, e := range doc {
					if s, ok := e.Value.(string); ok && e.Key == "name" && s == "_id_" {
						primary = true
					}
					if e.Key == "ns" || e.Key == "v" {
						continue
					}
					idx = append(idx, e)
				}
				if primary {
					continue
				}
				if err := db.RunCommand(ctx, bson.D{{Key: "createIndexes", Value: obj}, {Key: "indexes", Value: bson.A{idx}}}).Err(); err != nil {
					progress(map[string]any{"warning": fmt.Sprintf("%s: create index: %s", obj, err)})
				}
			}
			ierr := icur.Err()
			icur.Close(ctx)
			if ierr != nil {
				progress(map[string]any{"warning": fmt.Sprintf("%s: list indexes: %s", obj, ierr)})
			}
		}
		progress(map[string]any{"object": obj, "created": true})
		if spec.Mode == "structure" {
			continue
		}
		cur, err := from.Find(ctx, bson.D{})
		if err != nil {
			return err
		}
		var n int64
		var batch []any
		flush := func() error {
			if len(batch) == 0 {
				return nil
			}
			if _, err := to.InsertMany(ctx, batch); err != nil {
				return err
			}
			n += int64(len(batch))
			batch = batch[:0]
			progress(map[string]any{"object": obj, "rows": n})
			return nil
		}
		for cur.Next(ctx) {
			batch = append(batch, bson.Raw(append([]byte(nil), cur.Current...)))
			if len(batch) >= 1000 {
				if err := flush(); err != nil {
					cur.Close(ctx)
					return err
				}
			}
		}
		err = cur.Err()
		cur.Close(ctx)
		if err != nil {
			return err
		}
		if err := flush(); err != nil {
			return err
		}
		progress(map[string]any{"object": obj, "rows": n, "finished": true})
	}
	return nil
}

func copyRedis(ctx context.Context, src, dst *dataSource, spec copySpec, progress func(map[string]any)) error {
	sdb, _ := strconv.Atoi(nsAt(spec.NS, 0))
	ddb, _ := strconv.Atoi(nsAt(spec.TargetNS, 0))
	var n int64
	return src.withDB(ctx, sdb, func(sc redis.Cmdable) error {
		return dst.withDB(ctx, ddb, func(dc redis.Cmdable) error {
			return src.redisKeys(ctx, sc, spec.Objects, func(k string) error {
				dump, err := sc.Dump(ctx, k).Result()
				if err != nil {
					return err
				}
				ttl := sc.PTTL(ctx, k).Val()
				if ttl < 0 {
					ttl = 0
				}
				if err := dc.RestoreReplace(ctx, k, ttl, dump).Err(); err != nil {
					return fmt.Errorf("%s: %w", k, err)
				}
				n++
				if n%200 == 0 {
					progress(map[string]any{"object": strings.Join(spec.Objects, ", "), "rows": n})
				}
				return nil
			})
		})
	})
}
