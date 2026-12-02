package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

type tableColumn struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	Nullable  bool   `json:"nullable"`
	Default   string `json:"default,omitempty"`
	Comment   string `json:"comment,omitempty"`
	PK        bool   `json:"pk,omitempty"`
	Extra     string `json:"extra,omitempty"`
	Identity  string `json:"identity,omitempty"`
	Generated bool   `json:"generated,omitempty"`
}

type tableIndex struct {
	Name    string   `json:"name"`
	Columns []string `json:"columns"`
	Unique  bool     `json:"unique"`
	Primary bool     `json:"primary,omitempty"`
	Def     string   `json:"def,omitempty"`
}

type tableFK struct {
	Name       string   `json:"name"`
	Columns    []string `json:"columns"`
	RefSchema  string   `json:"refSchema,omitempty"`
	RefTable   string   `json:"refTable"`
	RefColumns []string `json:"refColumns"`
	OnUpdate   string   `json:"onUpdate,omitempty"`
	OnDelete   string   `json:"onDelete,omitempty"`
}

type tableCheck struct {
	Name string `json:"name"`
	Expr string `json:"expr"`
}

type tableTrigger struct {
	Name string `json:"name"`
	Def  string `json:"def,omitempty"`
}

type tableInfo struct {
	Kind      string            `json:"kind"`
	Comment   string            `json:"comment,omitempty"`
	Columns   []tableColumn     `json:"columns"`
	Indexes   []tableIndex      `json:"indexes"`
	FKs       []tableFK         `json:"fks"`
	Checks    []tableCheck      `json:"checks"`
	Triggers  []tableTrigger    `json:"triggers"`
	Options   map[string]string `json:"options"`
	Partition string            `json:"partition,omitempty"`
	oid       uint32
}

// key returns the row locator: primary key, else a unique index over NOT NULL columns.
func (t *tableInfo) key() []string {
	var pk []string
	for _, c := range t.Columns {
		if c.PK {
			pk = append(pk, c.Name)
		}
	}
	if len(pk) > 0 {
		return pk
	}
	notNull := map[string]bool{}
	for _, c := range t.Columns {
		notNull[c.Name] = !c.Nullable
	}
	for _, ix := range t.Indexes {
		if !ix.Unique {
			continue
		}
		ok := len(ix.Columns) > 0
		for _, c := range ix.Columns {
			ok = ok && notNull[c]
		}
		if ok {
			return ix.Columns
		}
	}
	return nil
}

func (s *server) handleTableInfo(w http.ResponseWriter, r *http.Request) {
	var req nodeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	info, err := d.tableInfo(r.Context(), req.NS, req.Object)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, info)
}

// Metadata is cached briefly to merge repeated introspections of one request and rapid
// paging. DDL clears it immediately; other structure-changing endpoints rely on the TTL.
const metaCacheTTL = 2 * time.Second

type cachedInfo struct {
	info *tableInfo
	exp  time.Time
}

func (d *dataSource) clearMeta() {
	d.infoCache.Range(func(k, _ any) bool {
		d.infoCache.Delete(k)
		return true
	})
}

func (d *dataSource) tableInfo(ctx context.Context, ns []string, table string) (*tableInfo, error) {
	key := strings.Join(ns, "\x1f") + "\x1f" + table
	if v, ok := d.infoCache.Load(key); ok {
		c := v.(cachedInfo)
		if time.Now().Before(c.exp) {
			return c.info, nil
		}
		d.infoCache.Delete(key)
	}
	p, err := d.pool(ctx, dbKey(d.Engine, ns))
	if err != nil {
		return nil, err
	}
	t := &tableInfo{Options: map[string]string{}, Columns: []tableColumn{}, Indexes: []tableIndex{}, FKs: []tableFK{}, Checks: []tableCheck{}, Triggers: []tableTrigger{}}
	switch d.Engine {
	case "mysql":
		err = d.mysqlTableInfo(ctx, p, nsAt(ns, 0), table, t)
	case "postgres":
		err = pgTableInfo(ctx, p, nsAt(ns, 1), table, t)
	case "sqlserver":
		err = mssqlTableInfo(ctx, p, ns, table, t)
	case "oracle":
		err = oraTableInfo(ctx, p, ns, table, t)
	case "elasticsearch":
		err = esTableInfo(ctx, p, table, t)
	default:
		err = sqliteTableInfo(ctx, p, ns, table, t)
	}
	if err == nil {
		d.infoCache.Store(key, cachedInfo{t, time.Now().Add(metaCacheTTL)})
	}
	return t, err
}

var numericRe = regexp.MustCompile(`^-?\d+(\.\d+)?$`)

func (d *dataSource) mysqlTableInfo(ctx context.Context, p *sql.DB, db, table string, t *tableInfo) error {
	rows, err := queryStrings(ctx, p, "SELECT TABLE_TYPE, ENGINE, TABLE_COLLATION, TABLE_COMMENT, ROW_FORMAT, AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?", db, table)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return fmt.Errorf("table %s.%s not found", db, table)
	}
	t.Kind = map[string]string{"VIEW": "view"}[rows[0][0]]
	if t.Kind == "" {
		t.Kind = "table"
	}
	t.Comment = rows[0][3]
	t.Options = map[string]string{"engine": rows[0][1], "collation": rows[0][2], "comment": rows[0][3], "row_format": rows[0][4], "auto_increment": rows[0][5]}
	if cs := strings.SplitN(rows[0][2], "_", 2); len(cs) == 2 {
		t.Options["charset"] = cs[0]
	}
	if d.version == "" {
		d.version, _ = d.serverVersion(ctx)
	}
	rows, err = queryStrings(ctx, p, "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT, COLUMN_KEY, EXTRA, COLUMN_DEFAULT IS NULL FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION", db, table)
	if err != nil {
		return err
	}
	for _, r := range rows {
		def := r[3]
		if r[7] == "1" {
			def = ""
		} else if d.flavor == "mariadb" {
			if def == "NULL" {
				def = ""
			}
		} else if !strings.Contains(r[6], "DEFAULT_GENERATED") && !numericRe.MatchString(def) {
			def = sqlLiteral("mysql", def)
		}
		t.Columns = append(t.Columns, tableColumn{Name: r[0], Type: r[1], Nullable: r[2] == "YES", Default: def, Comment: r[4], PK: r[5] == "PRI", Extra: strings.TrimSpace(strings.ReplaceAll(r[6], "DEFAULT_GENERATED", ""))})
	}
	rows, _ = queryStrings(ctx, p, "SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX", db, table)
	for _, r := range rows {
		if n := len(t.Indexes); n > 0 && t.Indexes[n-1].Name == r[0] {
			t.Indexes[n-1].Columns = append(t.Indexes[n-1].Columns, r[2])
			continue
		}
		t.Indexes = append(t.Indexes, tableIndex{Name: r[0], Columns: []string{r[2]}, Unique: r[1] == "0", Primary: r[0] == "PRIMARY"})
	}
	rows, _ = queryStrings(ctx, p, `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
		FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
		WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, db, table)
	for _, r := range rows {
		if n := len(t.FKs); n > 0 && t.FKs[n-1].Name == r[0] {
			t.FKs[n-1].Columns = append(t.FKs[n-1].Columns, r[1])
			t.FKs[n-1].RefColumns = append(t.FKs[n-1].RefColumns, r[4])
			continue
		}
		t.FKs = append(t.FKs, tableFK{Name: r[0], Columns: []string{r[1]}, RefSchema: r[2], RefTable: r[3], RefColumns: []string{r[4]}, OnUpdate: r[5], OnDelete: r[6]})
	}
	rows, _ = queryStrings(ctx, p, `SELECT cc.CONSTRAINT_NAME, cc.CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS cc
		JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
		WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`, db, table)
	for _, r := range rows {
		t.Checks = append(t.Checks, tableCheck{Name: r[0], Expr: r[1]})
	}
	rows, _ = queryStrings(ctx, p, "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?", db, table)
	for _, r := range rows {
		t.Triggers = append(t.Triggers, tableTrigger{Name: r[0]})
	}
	if t.Kind == "table" {
		if ddl, err := mysqlShowCreate(ctx, p, "TABLE", db, table); err == nil {
			if i := strings.Index(ddl, "PARTITION BY"); i >= 0 {
				t.Partition = strings.TrimSuffix(strings.TrimSpace(ddl[i:]), "*/")
			}
		}
	}
	return nil
}

func pgOID(ctx context.Context, p *sql.DB, schema, name string) (uint32, string, error) {
	var oid uint32
	var kind string
	err := p.QueryRowContext(ctx, `SELECT c.oid, c.relkind::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, schema, name).Scan(&oid, &kind)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, "", fmt.Errorf("relation %s.%s not found", schema, name)
	}
	return oid, kind, err
}

var fkRules = map[string]string{"a": "NO ACTION", "r": "RESTRICT", "c": "CASCADE", "n": "SET NULL", "d": "SET DEFAULT"}

func pgTableInfo(ctx context.Context, p *sql.DB, schema, table string, t *tableInfo) error {
	oid, kind, err := pgOID(ctx, p, schema, table)
	if err != nil {
		return err
	}
	t.oid = oid
	t.Kind = map[string]string{"v": "view", "m": "matview", "S": "sequence"}[kind]
	if t.Kind == "" {
		t.Kind = "table"
	}
	p.QueryRowContext(ctx, "SELECT coalesce(obj_description($1::oid, 'pg_class'), ''), coalesce(pg_get_partkeydef($1::oid), '')", oid).Scan(&t.Comment, &t.Partition)
	if t.Partition != "" {
		t.Partition = "PARTITION BY " + t.Partition
	}
	t.Options["comment"] = t.Comment
	rows, err := queryStrings(ctx, p, `SELECT a.attname, format_type(a.atttypid, a.atttypmod), (NOT a.attnotnull)::text, coalesce(pg_get_expr(d.adbin, d.adrelid), ''),
			coalesce(col_description(a.attrelid, a.attnum), ''), a.attidentity::text, a.attgenerated::text,
			EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = a.attrelid AND c.contype = 'p' AND a.attnum = ANY (c.conkey))::text
		FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
		WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, oid)
	if err != nil {
		return err
	}
	for _, r := range rows {
		t.Columns = append(t.Columns, tableColumn{Name: r[0], Type: r[1], Nullable: r[2] == "true", Default: r[3], Comment: r[4], Identity: r[5], Generated: r[6] == "s", PK: r[7] == "true"})
	}
	rows, _ = queryStrings(ctx, p, `SELECT i.relname, x.indisunique::text, x.indisprimary::text, pg_get_indexdef(x.indexrelid),
			coalesce(array_to_string(ARRAY(SELECT a.attname FROM unnest(x.indkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.n ORDER BY k.o), chr(31)), '')
		FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE x.indrelid = $1::oid ORDER BY x.indisprimary DESC, i.relname`, oid)
	for _, r := range rows {
		t.Indexes = append(t.Indexes, tableIndex{Name: r[0], Unique: r[1] == "true", Primary: r[2] == "true", Def: r[3], Columns: splitUS(r[4])})
	}
	rows, _ = queryStrings(ctx, p, `SELECT c.conname, c.contype::text, pg_get_constraintdef(c.oid),
			coalesce(array_to_string(ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.o), chr(31)), ''),
			coalesce(fn.nspname, ''), coalesce(fc.relname, ''),
			coalesce(array_to_string(ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.o), chr(31)), ''),
			c.confupdtype::text, c.confdeltype::text
		FROM pg_constraint c LEFT JOIN pg_class fc ON fc.oid = c.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
		WHERE c.conrelid = $1::oid ORDER BY c.conname`, oid)
	for _, r := range rows {
		switch r[1] {
		case "f":
			t.FKs = append(t.FKs, tableFK{Name: r[0], Columns: splitUS(r[3]), RefSchema: r[4], RefTable: r[5], RefColumns: splitUS(r[6]), OnUpdate: fkRules[r[7]], OnDelete: fkRules[r[8]]})
		case "c":
			t.Checks = append(t.Checks, tableCheck{Name: r[0], Expr: strings.TrimPrefix(r[2], "CHECK ")})
		}
	}
	rows, _ = queryStrings(ctx, p, "SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = $1::oid AND NOT tgisinternal ORDER BY tgname", oid)
	for _, r := range rows {
		t.Triggers = append(t.Triggers, tableTrigger{Name: r[0], Def: r[1]})
	}
	return nil
}

func sqliteTableInfo(ctx context.Context, p *sql.DB, ns []string, table string, t *tableInfo) error {
	schema := "main"
	if len(ns) > 0 && nsAt(ns, 0) != "" {
		schema = nsAt(ns, 0)
	}
	q := func(pragma string) string {
		return "PRAGMA " + quoteIdent("sqlite", schema) + "." + pragma + "(" + quoteIdent("sqlite", table) + ")"
	}
	rows, err := queryStrings(ctx, p, "SELECT type, sql FROM "+sqliteSchema(ns)+" WHERE name = ?", table)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return fmt.Errorf("table %s not found", table)
	}
	t.Kind = rows[0][0]
	t.Checks = append(t.Checks, sqliteChecks(rows[0][1])...)
	rows, err = queryStrings(ctx, p, q("table_xinfo"))
	if err != nil {
		return err
	}
	for _, r := range rows { // cid name type notnull dflt_value pk hidden
		t.Columns = append(t.Columns, tableColumn{Name: r[1], Type: r[2], Nullable: r[3] == "0", Default: r[4], PK: r[5] != "0", Generated: r[6] == "2" || r[6] == "3"})
	}
	rows, _ = queryStrings(ctx, p, q("index_list"))
	for _, r := range rows { // seq name unique origin partial
		ix := tableIndex{Name: r[1], Unique: r[2] == "1", Primary: r[3] == "pk"}
		cols, _ := queryStrings(ctx, p, "PRAGMA "+quoteIdent("sqlite", schema)+".index_info("+quoteIdent("sqlite", r[1])+")")
		for _, c := range cols {
			ix.Columns = append(ix.Columns, c[2])
		}
		t.Indexes = append(t.Indexes, ix)
	}
	rows, _ = queryStrings(ctx, p, q("foreign_key_list"))
	for _, r := range rows { // id seq table from to on_update on_delete match
		if n := len(t.FKs); n > 0 && t.FKs[n-1].Name == "fk_"+r[0] {
			t.FKs[n-1].Columns = append(t.FKs[n-1].Columns, r[3])
			t.FKs[n-1].RefColumns = append(t.FKs[n-1].RefColumns, r[4])
			continue
		}
		t.FKs = append(t.FKs, tableFK{Name: "fk_" + r[0], Columns: []string{r[3]}, RefTable: r[2], RefColumns: []string{r[4]}, OnUpdate: r[5], OnDelete: r[6]})
	}
	rows, _ = queryStrings(ctx, p, "SELECT name, sql FROM "+sqliteSchema(ns)+" WHERE type = 'trigger' AND tbl_name = ?", table)
	for _, r := range rows {
		t.Triggers = append(t.Triggers, tableTrigger{Name: r[0], Def: r[1]})
	}
	return nil
}

var sqliteCheckRe = regexp.MustCompile(`(?i)(?:\bCONSTRAINT\s+("[^"]*"|` + "`[^`]*`" + `|\[[^\]]*\]|\w+)\s+)?\bCHECK\s*\(`)

// sqliteChecks extracts the CHECK constraints of a CREATE TABLE statement; column checks come back as table checks.
func sqliteChecks(ddl string) []tableCheck {
	// Blank out quoted text and comments so only real syntax is matched.
	m := []byte(ddl)
	for i := 0; i < len(m); i++ {
		open, end := 1, ""
		switch {
		case m[i] == '\'' || m[i] == '"' || m[i] == '`':
			end = string(m[i])
		case m[i] == '[':
			end = "]"
		case strings.HasPrefix(ddl[i:], "--"):
			open, end = 2, "\n"
		case strings.HasPrefix(ddl[i:], "/*"):
			open, end = 2, "*/"
		default:
			continue
		}
		j := strings.Index(ddl[i+open:], end)
		if j < 0 {
			j = len(ddl) - i - open
		}
		for k := i + open; k < i+open+j; k++ {
			m[k] = ' '
		}
		i += open + j + len(end) - 1
	}
	var out []tableCheck
	for _, loc := range sqliteCheckRe.FindAllSubmatchIndex(m, -1) {
		depth, end := 0, -1
		for k := loc[1] - 1; k < len(m) && end < 0; k++ {
			switch m[k] {
			case '(':
				depth++
			case ')':
				if depth--; depth == 0 {
					end = k
				}
			}
		}
		if end < 0 {
			break
		}
		ck := tableCheck{Expr: strings.TrimSpace(ddl[loc[1]:end])}
		if loc[2] >= 0 {
			ck.Name = strings.Trim(ddl[loc[2]:loc[3]], "\"`[]")
		}
		out = append(out, ck)
	}
	return out
}
