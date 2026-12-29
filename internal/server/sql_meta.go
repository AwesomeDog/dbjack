package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

type node struct {
	Kind     string   `json:"kind"`
	Name     string   `json:"name"`
	NS       []string `json:"ns"`
	Object   string   `json:"object,omitempty"`
	Detail   string   `json:"detail,omitempty"`
	Hover    string   `json:"hover,omitempty"`
	Leaf     bool     `json:"leaf,omitempty"`
	Children []node   `json:"children,omitempty"`
}

type nodeReq struct {
	DS     string   `json:"ds"`
	Kind   string   `json:"kind"`
	NS     []string `json:"ns"`
	Object string   `json:"object"`
}

func human(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d B", n)
}

func folder(name string, ns []string, object string, kids []node) node {
	if kids == nil {
		kids = []node{}
	}
	return node{Kind: "folder", Name: name, NS: ns, Object: object, Detail: strconv.Itoa(len(kids)), Children: kids}
}

func queryStrings(ctx context.Context, p *sql.DB, q string, args ...any) ([][]string, error) {
	rows, err := p.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	var out [][]string
	for rows.Next() {
		vals := make([]sql.NullString, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]string, len(cols))
		for i, v := range vals {
			row[i] = v.String
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func splitUS(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, "\x1f")
}

func (s *server) handleChildren(w http.ResponseWriter, r *http.Request) {
	var req nodeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	var nodes []node
	var err error
	switch d.Engine {
	case "mongodb":
		nodes, err = d.mongoChildren(r.Context(), req)
	case "redis":
		nodes, err = d.redisChildren(r.Context(), req)
	case "kafka":
		nodes, err = d.kafkaChildren(r.Context(), req)
	default:
		nodes, err = d.sqlChildren(r.Context(), req)
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	if nodes == nil {
		nodes = []node{}
	}
	writeJSON(w, nodes)
}

func (d *dataSource) sqlChildren(ctx context.Context, req nodeReq) ([]node, error) {
	switch req.Kind {
	case "datasource":
		switch d.Engine {
		case "sqlite":
			return []node{{Kind: "schema", Name: "main", NS: []string{"main"}}}, nil
		case "sqlserver", "oracle", "elasticsearch":
			p, err := d.pool(ctx, "")
			if err != nil {
				return nil, err
			}
			switch d.Engine {
			case "oracle":
				return oraSchemaNodes(ctx, p)
			case "elasticsearch":
				name, err := d.esClusterName(ctx)
				return []node{{Kind: "database", Name: name, NS: []string{name}}}, err
			}
			rows, err := queryStrings(ctx, p, "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 ORDER BY name")
			if err != nil {
				return nil, err
			}
			var out []node
			for _, r := range rows {
				out = append(out, node{Kind: "database", Name: r[0], NS: []string{r[0]}})
			}
			return out, nil
		case "mysql":
			p, err := d.pool(ctx, "")
			if err != nil {
				return nil, err
			}
			rows, err := queryStrings(ctx, p, "SHOW DATABASES")
			if err != nil {
				return nil, err
			}
			var out []node
			for _, r := range rows {
				out = append(out, node{Kind: "database", Name: r[0], NS: []string{r[0]}})
			}
			return out, nil
		default:
			p, err := d.pool(ctx, "")
			if err != nil {
				return nil, err
			}
			rows, err := queryStrings(ctx, p, "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname")
			if err != nil {
				return nil, err
			}
			var out []node
			for _, r := range rows {
				out = append(out, node{Kind: "database", Name: r[0], NS: []string{r[0]}})
			}
			return out, nil
		}
	case "database":
		if d.Engine == "sqlserver" {
			p, err := d.pool(ctx, "")
			if err != nil {
				return nil, err
			}
			return mssqlSchemas(ctx, p, nsAt(req.NS, 0))
		}
		if d.Engine == "postgres" {
			p, err := d.pool(ctx, nsAt(req.NS, 0))
			if err != nil {
				return nil, err
			}
			rows, err := queryStrings(ctx, p, `SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema' ORDER BY nspname`)
			if err != nil {
				return nil, err
			}
			var out []node
			for _, r := range rows {
				out = append(out, node{Kind: "schema", Name: r[0], NS: []string{nsAt(req.NS, 0), r[0]}})
			}
			return out, nil
		}
		return d.sqlObjects(ctx, req.NS)
	case "schema":
		return d.sqlObjects(ctx, req.NS)
	case "table", "view", "matview":
		info, err := d.tableInfo(ctx, req.NS, req.Object)
		if err != nil {
			return nil, err
		}
		return tableChildren(req.NS, req.Object, info), nil
	}
	return nil, nil
}

func tableChildren(ns []string, object string, info *tableInfo) []node {
	var cols, keys, idx, fks, checks, trg []node
	for _, c := range info.Columns {
		detail := c.Type
		if !c.Nullable {
			detail += " not null"
		}
		if c.Default != "" {
			detail += " = " + c.Default
		}
		cols = append(cols, node{Kind: "column", Name: c.Name, NS: ns, Object: object, Detail: detail, Hover: c.Comment, Leaf: true})
	}
	for _, ix := range info.Indexes {
		n := node{Kind: "index", Name: ix.Name, NS: ns, Object: object, Detail: "(" + strings.Join(ix.Columns, ", ") + ")", Leaf: true}
		if ix.Primary {
			n.Kind = "key"
			keys = append(keys, n)
			continue
		}
		if ix.Unique {
			n.Detail = "unique " + n.Detail
		}
		idx = append(idx, n)
	}
	for _, fk := range info.FKs {
		fks = append(fks, node{Kind: "fk", Name: fk.Name, NS: ns, Object: object, Detail: "(" + strings.Join(fk.Columns, ", ") + ") → " + fk.RefTable + "(" + strings.Join(fk.RefColumns, ", ") + ")", Leaf: true})
	}
	for _, ck := range info.Checks {
		checks = append(checks, node{Kind: "check", Name: ck.Name, NS: ns, Object: object, Detail: ck.Expr, Leaf: true})
	}
	for _, t := range info.Triggers {
		trg = append(trg, node{Kind: "trigger", Name: t.Name, NS: ns, Object: t.Name, Detail: object, Leaf: true})
	}
	out := []node{folder("columns", ns, object, cols)}
	if len(keys) > 0 {
		out = append(out, folder("keys", ns, object, keys))
	}
	if len(fks) > 0 {
		out = append(out, folder("foreign keys", ns, object, fks))
	}
	if len(idx) > 0 {
		out = append(out, folder("indexes", ns, object, idx))
	}
	if len(checks) > 0 {
		out = append(out, folder("checks", ns, object, checks))
	}
	if len(trg) > 0 {
		out = append(out, folder("triggers", ns, object, trg))
	}
	return out
}

func (d *dataSource) sqlObjects(ctx context.Context, ns []string) ([]node, error) {
	p, err := d.pool(ctx, dbKey(d.Engine, ns))
	if err != nil {
		return nil, err
	}
	var tables, views, matviews, routines, triggers, events, sequences, types []node
	switch d.Engine {
	case "sqlserver":
		return mssqlObjects(ctx, p, ns)
	case "oracle":
		return oraObjects(ctx, p, ns)
	case "elasticsearch":
		return esObjects(ctx, d, p, ns)
	case "mysql":
		db := nsAt(ns, 0)
		rows, err := queryStrings(ctx, p, "SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, COALESCE(DATA_LENGTH,0)+COALESCE(INDEX_LENGTH,0), TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME", db)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			n := node{Kind: "table", Name: r[0], NS: ns, Object: r[0], Detail: r[4]}
			if r[1] == "VIEW" {
				n.Kind, n.Detail = "view", ""
				views = append(views, n)
				continue
			}
			if r[2] != "" {
				rc, _ := strconv.ParseInt(r[2], 10, 64)
				sz, _ := strconv.ParseInt(r[3], 10, 64)
				n.Hover = fmt.Sprintf("~%s rows · %s (statistics)", strconv.FormatInt(rc, 10), human(sz))
			}
			tables = append(tables, n)
		}
		rows, _ = queryStrings(ctx, p, "SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME", db)
		for _, r := range rows {
			routines = append(routines, node{Kind: "routine", Name: r[0], NS: ns, Object: r[0], Detail: strings.ToLower(r[1]), Leaf: true})
		}
		rows, _ = queryStrings(ctx, p, "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME", db)
		for _, r := range rows {
			triggers = append(triggers, node{Kind: "trigger", Name: r[0], NS: ns, Object: r[0], Detail: r[1], Leaf: true})
		}
		rows, _ = queryStrings(ctx, p, "SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME", db)
		for _, r := range rows {
			events = append(events, node{Kind: "event", Name: r[0], NS: ns, Object: r[0], Leaf: true})
		}
		return []node{folder("tables", ns, "", tables), folder("views", ns, "", views), folder("routines", ns, "", routines), folder("triggers", ns, "", triggers), folder("events", ns, "", events)}, nil
	case "postgres":
		schema := nsAt(ns, 1)
		rows, err := queryStrings(ctx, p, `SELECT c.relname, c.relkind::text, c.reltuples::bigint, pg_total_relation_size(c.oid), coalesce(obj_description(c.oid, 'pg_class'), '')
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','S','f') AND NOT c.relispartition ORDER BY c.relname`, schema)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			n := node{Kind: "table", Name: r[0], NS: ns, Object: r[0], Detail: r[4]}
			rc, _ := strconv.ParseInt(r[2], 10, 64)
			sz, _ := strconv.ParseInt(r[3], 10, 64)
			if rc >= 0 {
				n.Hover = fmt.Sprintf("~%d rows · %s (statistics)", rc, human(sz))
			} else {
				n.Hover = human(sz)
			}
			switch r[1] {
			case "v":
				n.Kind, n.Hover = "view", ""
				views = append(views, n)
			case "m":
				n.Kind = "matview"
				matviews = append(matviews, n)
			case "S":
				n.Kind, n.Hover, n.Leaf = "sequence", "", true
				sequences = append(sequences, n)
			default:
				tables = append(tables, n)
			}
		}
		rows, _ = queryStrings(ctx, p, `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', p.prokind::text
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 ORDER BY 1`, schema)
		for _, r := range rows {
			k := map[string]string{"f": "function", "p": "procedure", "a": "aggregate", "w": "window"}[r[1]]
			routines = append(routines, node{Kind: "routine", Name: r[0], NS: ns, Object: r[0], Detail: k, Leaf: true})
		}
		rows, _ = queryStrings(ctx, p, `SELECT t.typname, t.typtype::text FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
			WHERE n.nspname = $1 AND (t.typtype IN ('e','d','r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')) ORDER BY 1`, schema)
		for _, r := range rows {
			k := map[string]string{"e": "enum", "d": "domain", "r": "range", "c": "composite"}[r[1]]
			types = append(types, node{Kind: "type", Name: r[0], NS: ns, Object: r[0], Detail: k, Leaf: true})
		}
		return []node{folder("tables", ns, "", tables), folder("views", ns, "", views), folder("materialized views", ns, "", matviews),
			folder("functions", ns, "", routines), folder("sequences", ns, "", sequences), folder("types", ns, "", types)}, nil
	default:
		rows, err := queryStrings(ctx, p, "SELECT type, name, tbl_name FROM "+sqliteSchema(ns)+" WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			switch r[0] {
			case "table":
				tables = append(tables, node{Kind: "table", Name: r[1], NS: ns, Object: r[1]})
			case "view":
				views = append(views, node{Kind: "view", Name: r[1], NS: ns, Object: r[1]})
			case "trigger":
				triggers = append(triggers, node{Kind: "trigger", Name: r[1], NS: ns, Object: r[1], Detail: r[2], Leaf: true})
			}
		}
		return []node{folder("tables", ns, "", tables), folder("views", ns, "", views), folder("triggers", ns, "", triggers)}, nil
	}
}

func sqliteSchema(ns []string) string {
	if len(ns) > 0 && nsAt(ns, 0) != "" && nsAt(ns, 0) != "main" {
		return quoteIdent("sqlite", nsAt(ns, 0)) + ".sqlite_schema"
	}
	return "sqlite_schema"
}

// handleColumns returns table → columns of one namespace in a single query.
func (s *server) handleColumns(w http.ResponseWriter, r *http.Request) {
	var req nodeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil || d.Engine == "mongodb" || d.Engine == "redis" {
		writeJSON(w, map[string][]string{})
		return
	}
	ctx := r.Context()
	p, err := d.pool(ctx, dbKey(d.Engine, req.NS))
	if err != nil {
		writeErr(w, err)
		return
	}
	var rows [][]string
	switch d.Engine {
	case "mysql":
		rows, err = queryStrings(ctx, p, "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION", nsAt(req.NS, 0))
	case "sqlserver":
		rows, err = mssqlColumns(ctx, p, req.NS)
	case "oracle":
		rows, err = oraColumns(ctx, p, req.NS)
	case "elasticsearch":
		rows, err = queryStrings(ctx, p, "SYS COLUMNS TABLE LIKE '%'")
		for i, r := range rows {
			rows[i] = []string{r[2], r[3]}
		}
	case "postgres":
		rows, err = queryStrings(ctx, p, `SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`, nsAt(req.NS, 1))
	default:
		rows, err = queryStrings(ctx, p, "SELECT m.name, p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, p.cid")
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	out := map[string][]string{}
	for _, r := range rows {
		out[r[0]] = append(out[r[0]], r[1])
	}
	writeJSON(w, out)
}

type objName struct {
	Kind string   `json:"kind"`
	NS   []string `json:"ns"`
	Name string   `json:"name"`
}

func (s *server) handleNames(w http.ResponseWriter, r *http.Request) {
	var req nodeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	var out []objName
	var err error
	switch d.Engine {
	case "mongodb":
		out, err = d.mongoNames(r.Context())
	case "redis":
		out = []objName{}
	case "kafka":
		out, err = d.kafkaNames(r.Context())
	default:
		out, err = d.sqlNames(r.Context())
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, out)
}

func (d *dataSource) sqlNames(ctx context.Context) ([]objName, error) {
	out := []objName{}
	switch d.Engine {
	case "sqlserver", "oracle", "elasticsearch":
		p, err := d.pool(ctx, "")
		if err != nil {
			return nil, err
		}
		switch d.Engine {
		case "sqlserver":
			return mssqlNames(ctx, p)
		case "oracle":
			return oraNames(ctx, p)
		}
		nodes, err := esObjects(ctx, d, p, nil)
		if err != nil {
			return nil, err
		}
		name, _ := d.esClusterName(ctx)
		for _, f := range nodes {
			for _, n := range f.Children {
				out = append(out, objName{Kind: n.Kind, NS: []string{name}, Name: n.Name})
			}
		}
		return out, nil
	case "mysql":
		p, err := d.pool(ctx, "")
		if err != nil {
			return nil, err
		}
		rows, err := queryStrings(ctx, p, `SELECT TABLE_SCHEMA, TABLE_NAME, IF(TABLE_TYPE = 'VIEW', 'view', 'table') FROM information_schema.TABLES
			WHERE TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
			UNION ALL SELECT ROUTINE_SCHEMA, ROUTINE_NAME, 'routine' FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA NOT IN ('mysql', 'sys')`)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, objName{Kind: r[2], NS: []string{r[0]}, Name: r[1]})
		}
	case "postgres":
		p, err := d.pool(ctx, "")
		if err != nil {
			return nil, err
		}
		dbs, err := queryStrings(ctx, p, "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate")
		if err != nil {
			return nil, err
		}
		for _, db := range dbs {
			dp, err := d.pool(ctx, db[0])
			if err != nil {
				continue
			}
			rows, err := queryStrings(ctx, dp, `SELECT n.nspname, c.relname, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' WHEN 'S' THEN 'sequence' ELSE 'table' END
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE c.relkind IN ('r','p','v','m','S','f') AND NOT c.relispartition AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
				UNION ALL SELECT n.nspname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', 'routine'
				FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'`)
			if err != nil {
				continue
			}
			for _, r := range rows {
				out = append(out, objName{Kind: r[2], NS: []string{db[0], r[0]}, Name: r[1]})
			}
		}
	default:
		p, err := d.pool(ctx, "")
		if err != nil {
			return nil, err
		}
		rows, err := queryStrings(ctx, p, "SELECT type, name FROM sqlite_schema WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%'")
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, objName{Kind: r[0], NS: []string{"main"}, Name: r[1]})
		}
	}
	return out, nil
}
