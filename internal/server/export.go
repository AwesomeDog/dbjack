package server

import (
	"archive/zip"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/stdlib"
	"go.mongodb.org/mongo-driver/v2/bson"
)

// numStr is a numeric value kept as text (DECIMAL etc.); rendered unquoted.
type numStr string

type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func exportVal(v any, typ, engine string) any {
	t := strings.ToUpper(typ)
	switch x := v.(type) {
	case []byte:
		switch engine {
		case "mysql":
			switch {
			case strings.Contains(t, "INT") || t == "YEAR" || t == "DECIMAL" || t == "FLOAT" || t == "DOUBLE" || t == "NUMERIC":
				return numStr(x)
			case strings.Contains(t, "BLOB") || strings.Contains(t, "BINARY") || t == "BIT" || t == "GEOMETRY":
				if t != "BIT" && t != "GEOMETRY" && printable(x) {
					return string(x)
				}
				return x
			}
			return string(x)
		case "postgres":
			if t == "BYTEA" {
				return x
			}
			return string(x)
		case "sqlserver":
			switch {
			case t == "DECIMAL" || t == "NUMERIC" || t == "MONEY" || t == "SMALLMONEY":
				return numStr(x)
			case t == "UNIQUEIDENTIFIER" && len(x) == 16:
				return guid(x)
			}
		}
		if printable(x) && !binaryType(t) {
			return string(x)
		}
		return x
	case string:
		if engine == "oracle" && t == "NUMBER" {
			return numStr(x)
		}
	case time.Time:
		if t == "DATE" && engine != "oracle" {
			return x.Format("2006-01-02")
		}
		if engine == "postgres" && strings.Contains(t, "TZ") {
			return x.Format("2006-01-02 15:04:05.999999-07:00")
		}
		return x.Format("2006-01-02 15:04:05.999999")
	}
	return v
}

type exportSpec struct {
	DS        string   `json:"ds"`
	NS        []string `json:"ns"`
	Objects   []string `json:"objects"`
	Filter    string   `json:"filter"`
	Order     string   `json:"order"`
	Query     string   `json:"query"`
	Session   string   `json:"session"`
	Format    string   `json:"format"`  // sql | csv | json | ndjson | redis
	SQLMode   string   `json:"sqlMode"` // both | structure | data
	Batch     int      `json:"batch"`
	Delimiter string   `json:"delimiter"`
	Header    bool     `json:"header"`
	BOM       bool     `json:"bom"`
	Columns   []string `json:"columns"`
	Gzip      bool     `json:"gzip"`
	Table     string   `json:"table"`
	// Execute to File: statement under the caret / selection, like Execute.
	Cursor  int    `json:"cursor"`
	SelFrom int    `json:"selFrom"`
	SelTo   int    `json:"selTo"`
	Mode    string `json:"mode"`
}

func exportFail(w http.ResponseWriter, err error) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	msg, _ := json.Marshal(err.Error())
	fmt.Fprintf(w, "<script>parent.postMessage({dbjackExportError: %s}, '*')</script>%s", msg, html.EscapeString(err.Error()))
}

func (s *server) handleExport(w http.ResponseWriter, r *http.Request) {
	var spec exportSpec
	if err := json.Unmarshal([]byte(r.FormValue("spec")), &spec); err != nil {
		exportFail(w, err)
		return
	}
	d := s.byID[spec.DS]
	if d == nil {
		exportFail(w, errors.New("unknown data source"))
		return
	}
	if spec.Batch <= 0 {
		spec.Batch = 100
	}
	if spec.Delimiter == "" {
		spec.Delimiter = ","
	}
	if spec.SQLMode == "" {
		spec.SQLMode = "both"
	}
	ctx := r.Context()
	ext := map[string]string{"sql": "sql", "csv": "csv", "json": "json", "ndjson": "ndjson", "redis": "redis"}[spec.Format]
	if ext == "" {
		exportFail(w, fmt.Errorf("unsupported format %q", spec.Format))
		return
	}
	objects := spec.Objects
	var kinds map[string]string
	whole := d.Engine == "postgres" && spec.Query == "" && len(objects) == 0 && spec.Format == "sql" && spec.SQLMode != "data"
	if spec.Query == "" && len(objects) == 0 && d.Engine != "redis" {
		objs, err := d.listExportObjects(ctx, spec.NS, whole)
		if err != nil {
			exportFail(w, err)
			return
		}
		kinds = make(map[string]string, len(objs))
		for _, o := range objs {
			objects = append(objects, o.name)
			kinds[o.name] = o.kind
		}
	}
	// Whole-namespace SQL: non-tables get DDL only, since INSERT cannot restore them.
	objSpec := func(obj string) exportSpec {
		if whole && kinds[obj] != "table" {
			s := spec
			s.SQLMode = "structure"
			return s
		}
		return spec
	}
	nsName := strings.Join(spec.NS, "_")
	if nsName == "" {
		nsName = "export"
	}
	// Execute to File / complete result: run in the tab session.
	if spec.Query != "" {
		var ss *session
		if spec.Session != "" {
			ss, _, _ = s.session(spec.Session, spec.DS)
		}
		s.exportQuery(w, r, d, ss, spec, ext)
		return
	}
	single := len(objects) == 1 || d.Engine == "redis"
	started := false
	start := func(name string) io.Writer {
		started = true
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename=\""+strings.ReplaceAll(name, "\"", "_")+"\"")
		return w
	}
	var bom []byte
	if spec.BOM && spec.Format == "csv" {
		bom = []byte("\xEF\xBB\xBF")
	}
	if single {
		name := nsName
		if len(objects) == 1 {
			name = strings.TrimRight(strings.ReplaceAll(objects[0], "*", ""), ":")
			if name == "" {
				name = nsName
			}
		}
		name += "." + ext
		if spec.Gzip {
			name += ".gz"
		}
		var out io.Writer
		var gz *gzip.Writer
		lazy := &lazyWriter{prefix: bom, open: func() io.Writer {
			out = start(name)
			if spec.Gzip {
				gz = gzip.NewWriter(out)
				return gz
			}
			return out
		}}
		var obj string
		if len(objects) > 0 {
			obj = objects[0]
		}
		err := d.exportObject(ctx, lazy, objSpec(obj), obj, kinds[obj], objects)
		if err != nil {
			if !started && !lazy.opened {
				exportFail(w, err)
				return
			}
			slog.Error("export failed", "err", err)
			if spec.Format == "sql" {
				fmt.Fprintf(lazy, "\n-- ERROR: %s\n", err)
			}
		}
		if gz != nil {
			gz.Close()
		}
		if !lazy.opened {
			start(name)
		}
		if err != nil {
			if f, ok := w.(http.Flusher); ok {
				f.Flush() // send the partial file and its error marker before aborting
			}
			// An incomplete chunked response makes the browser mark the download as failed.
			panic(http.ErrAbortHandler)
		}
		return
	}
	out := start(nsName + ".zip")
	zw := zip.NewWriter(out)
	for i, obj := range objects {
		f, err := zw.Create(fmt.Sprintf("%03d_%s.%s", i, obj, ext))
		if err != nil {
			return
		}
		if err := d.exportObject(ctx, &lazyWriter{prefix: bom, open: func() io.Writer { return f }}, objSpec(obj), obj, kinds[obj], nil); err != nil {
			if ctx.Err() != nil {
				return
			}
			ef, _ := zw.Create(fmt.Sprintf("%03d_%s.error.txt", i, obj))
			io.WriteString(ef, err.Error())
		}
	}
	if err := zw.Close(); err != nil {
		slog.Error("export zip close failed", "err", err)
	}
}

// lazyWriter defers sending headers until the first byte, so early errors can still be reported.
// prefix (the CSV BOM) is written on that first write, not before the query runs.
type lazyWriter struct {
	open   func() io.Writer
	prefix []byte
	w      io.Writer
	opened bool
}

func (l *lazyWriter) Write(p []byte) (int, error) {
	if !l.opened {
		l.w, l.opened = l.open(), true
		if len(l.prefix) > 0 {
			if _, err := l.w.Write(l.prefix); err != nil {
				return 0, err
			}
		}
	}
	return l.w.Write(p)
}

func (d *dataSource) listTables(ctx context.Context, ns []string) ([]string, error) {
	switch d.Engine {
	case "mongodb":
		c, err := d.mongoClient()
		if err != nil {
			return nil, err
		}
		names, err := c.Database(nsAt(ns, 0)).ListCollectionNames(ctx, bson.D{{Key: "type", Value: "collection"}})
		sort.Strings(names)
		return names, err
	}
	nodes, err := d.sqlObjects(ctx, ns)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, f := range nodes {
		if f.Name == "tables" {
			for _, t := range f.Children {
				out = append(out, t.Name)
			}
		}
	}
	return out, nil
}

type exportObj struct {
	name string
	kind string
}

// listExportObjects returns the objects of a namespace. whole includes every
// object kind for a SQL structure export, with dependencies first; otherwise
// only tables are listed.
func (d *dataSource) listExportObjects(ctx context.Context, ns []string, whole bool) ([]exportObj, error) {
	if !whole {
		names, err := d.listTables(ctx, ns)
		if err != nil {
			return nil, err
		}
		out := make([]exportObj, 0, len(names))
		for _, name := range names {
			out = append(out, exportObj{name: name, kind: "table"})
		}
		return out, nil
	}
	nodes, err := d.sqlObjects(ctx, ns)
	if err != nil {
		return nil, err
	}
	byFolder := make(map[string][]exportObj, len(nodes))
	for _, f := range nodes {
		for _, t := range f.Children {
			byFolder[f.Name] = append(byFolder[f.Name], exportObj{name: t.Name, kind: t.Kind})
		}
	}
	// Dependencies first: types and sequences, then relations, then views and routines.
	var out []exportObj
	for _, name := range []string{"types", "sequences", "tables", "views", "materialized views", "functions"} {
		out = append(out, byFolder[name]...)
	}
	return out, nil
}

func (spec exportSpec) writer(w io.Writer, engine, table string) rowWriter {
	switch spec.Format {
	case "csv":
		cw := csv.NewWriter(w)
		cw.Comma, _ = utf8.DecodeRuneInString(spec.Delimiter)
		return &csvWriter{w: cw, header: spec.Header}
	case "json", "ndjson":
		return &jsonWriter{w: w, ndjson: spec.Format == "ndjson"}
	default:
		return &sqlWriter{w: w, engine: engine, table: table, batch: spec.Batch}
	}
}

func (d *dataSource) exportObject(ctx context.Context, w io.Writer, spec exportSpec, obj, kind string, all []string) error {
	if kind == "" {
		kind = "table"
	}
	switch d.Engine {
	case "mongodb":
		return d.exportMongo(ctx, w, spec, obj)
	case "redis":
		return d.exportRedis(ctx, w, spec, all)
	}
	p, err := d.pool(ctx, dbKey(d.Engine, spec.NS))
	if err != nil {
		return err
	}
	q := qualified(d.Engine, spec.NS, obj)
	if spec.Format == "sql" && spec.SQLMode != "data" {
		ddl, err := d.ddl(ctx, spec.NS, kind, obj, nil)
		if err != nil {
			return err
		}
		if _, err := io.WriteString(w, ddl+"\n"); err != nil {
			return err
		}
		if spec.SQLMode == "structure" {
			return nil
		}
	}
	cols := "*"
	if len(spec.Columns) > 0 {
		var qc []string
		for _, c := range spec.Columns {
			qc = append(qc, quoteIdent(d.Engine, c))
		}
		cols = strings.Join(qc, ", ")
	}
	from := fullName(d.Engine, spec.NS, obj)
	if d.Engine != "elasticsearch" {
		from += " t" // sqlSelect and data/count use this alias; filters may reference t.col
	}
	query := "SELECT " + cols + " FROM " + from
	if strings.TrimSpace(spec.Filter) != "" {
		query += " WHERE " + spec.Filter
	}
	if strings.TrimSpace(spec.Order) != "" {
		query += " ORDER BY " + spec.Order
	}
	if d.Engine == "postgres" && spec.Format == "csv" {
		// CSV through COPY: streamed by the server, no per-row conversion here.
		conn, err := p.Conn(ctx)
		if err != nil {
			return err
		}
		defer conn.Close()
		opts := fmt.Sprintf("FORMAT csv, DELIMITER %s, HEADER %t", sqlLiteral("postgres", spec.Delimiter), spec.Header)
		return conn.Raw(func(dc any) error {
			_, err := dc.(*stdlib.Conn).Conn().PgConn().CopyTo(ctx, w, "COPY ("+query+") TO STDOUT WITH ("+opts+")")
			return err
		})
	}
	return writeQuery(ctx, p, d.Engine, query, spec.writer(w, d.Engine, q))
}

func writeQuery(ctx context.Context, p querier, engine, query string, rw rowWriter) error {
	rows, err := p.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	return writeRows(rows, engine, rw)
}

func writeRows(rows *sql.Rows, engine string, rw rowWriter) error {
	cts, err := rows.ColumnTypes()
	if err != nil {
		return err
	}
	names := make([]string, len(cts))
	types := make([]string, len(cts))
	for i, ct := range cts {
		names[i], types[i] = ct.Name(), ct.DatabaseTypeName()
	}
	if err := rw.begin(names); err != nil {
		return err
	}
	vals := make([]any, len(cts))
	ptrs := make([]any, len(cts))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return err
		}
		out := make([]any, len(vals))
		for i, v := range vals {
			out[i] = exportVal(v, types[i], engine)
		}
		if err := rw.row(out); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return rw.end()
}

func (s *server) exportQuery(w http.ResponseWriter, r *http.Request, d *dataSource, ss *session, spec exportSpec, ext string) {
	ctx := r.Context()
	if d.Engine == "redis" {
		exportFail(w, errors.New("Execute to File is not available for Redis"))
		return
	}
	name := "result." + ext
	if spec.Gzip {
		name += ".gz"
	}
	lazy := &lazyWriter{}
	if spec.BOM && spec.Format == "csv" {
		lazy.prefix = []byte("\xEF\xBB\xBF")
	}
	var gz *gzip.Writer
	lazy.open = func() io.Writer {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", "attachment; filename=\""+name+"\"")
		if spec.Gzip {
			gz = gzip.NewWriter(w)
			return gz
		}
		return w
	}
	run := func(ctx context.Context) error {
		if d.Engine == "mongodb" {
			return d.exportMongoQuery(ctx, lazy, spec, ss)
		}
		var q querier
		if ss != nil {
			c, err := ss.applyNS(ctx, spec.NS)
			if err != nil {
				return err
			}
			q = c
		} else {
			p, err := d.pool(ctx, dbKey(d.Engine, spec.NS))
			if err != nil {
				return err
			}
			q = p
		}
		table := spec.Table
		if table == "" {
			table = "my_table"
		}
		pick := execReq{Text: spec.Query, Cursor: spec.Cursor, SelFrom: spec.SelFrom, SelTo: spec.SelTo, Mode: orDefault(spec.Mode, "all")}
		stmts := chooseStatements(pick, d.Engine, func(t string) []stmt { return splitAll(t, d.Engine) })
		if spec.Format == "json" || spec.Format == "csv" {
			n := 0
			for _, st := range stmts {
				if queryWords[firstWord(st.Text)] {
					n++
				}
			}
			if n > 1 {
				return fmt.Errorf("Execute to File: %s supports one result set only; select a single statement", spec.Format)
			}
		}
		for _, st := range stmts {
			if !queryWords[firstWord(st.Text)] {
				if ss != nil {
					if _, err := ss.conns[ss.db].ExecContext(ctx, st.Text); err != nil {
						return err
					}
				}
				continue
			}
			if err := writeQuery(ctx, q, d.Engine, st.Text, spec.writer(lazy, d.Engine, table)); err != nil {
				return err
			}
		}
		return nil
	}
	var err error
	if ss != nil {
		err = ss.run(r, run)
	} else {
		err = run(ctx)
	}
	if err != nil {
		if !lazy.opened {
			exportFail(w, err)
			return
		}
		slog.Error("execute to file failed", "err", err)
	}
	if !lazy.opened {
		lazy.Write(nil)
	}
	if gz != nil {
		gz.Close()
	}
	if err != nil {
		if f, ok := w.(http.Flusher); ok {
			f.Flush() // send the partial file before aborting
		}
		// An incomplete chunked response makes the browser mark the download as failed.
		panic(http.ErrAbortHandler)
	}
}
