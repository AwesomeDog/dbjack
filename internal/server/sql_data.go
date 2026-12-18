package server

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/stdlib"
)

type dataReq struct {
	Session    string   `json:"session"`
	DS         string   `json:"ds"`
	NS         []string `json:"ns"`
	Object     string   `json:"object"`
	Kind       string   `json:"kind"`
	Filter     string   `json:"filter"`
	Order      string   `json:"order"`
	Projection string   `json:"projection"`
	Page       int      `json:"page"`
	Size       int      `json:"size"`
	Tx         string   `json:"tx"`
}

type dataResp struct {
	Query   string   `json:"query"`
	Columns []column `json:"columns"`
	Rows    [][]any  `json:"rows"`
	Docs    []any    `json:"docs,omitempty"`
	HasMore bool     `json:"hasMore"`
	Key     []string `json:"key"`
	Ms      int64    `json:"ms"`
	TxOpen  bool     `json:"txOpen"`
}

func sqlSelect(engine string, req dataReq, limit int) string {
	q := "SELECT t.*\nFROM " + qualified(engine, req.NS, req.Object) + " t"
	if engine == "elasticsearch" {
		q = "SELECT *\nFROM " + qualified(engine, req.NS, req.Object)
	}
	if strings.TrimSpace(req.Filter) != "" {
		q += "\nWHERE " + req.Filter
	}
	order := strings.TrimSpace(req.Order)
	if order == "" && engine == "sqlserver" {
		order = "(SELECT NULL)" // OFFSET needs ORDER BY
	}
	if order != "" {
		q += "\nORDER BY " + order
	}
	switch engine {
	case "sqlserver", "oracle":
		return q + fmt.Sprintf("\nOFFSET %d ROWS FETCH NEXT %d ROWS ONLY", req.Page*req.Size, limit)
	case "elasticsearch": // no OFFSET: the skipped rows are read and dropped
		return q + fmt.Sprintf("\nLIMIT %d", req.Page*req.Size+limit)
	}
	return q + fmt.Sprintf("\nLIMIT %d OFFSET %d", limit, req.Page*req.Size)
}

func (s *server) handleDataQuery(w http.ResponseWriter, r *http.Request) {
	var req dataReq
	if !readJSON(w, r, &req) {
		return
	}
	ss, d, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	if req.Size <= 0 {
		req.Size = 500
	}
	var resp dataResp
	err = ss.run(r, func(ctx context.Context) error {
		var err error
		if d.Engine == "mongodb" {
			resp, err = ss.mongoData(ctx, req)
			return err
		}
		c, err := ss.applyNS(ctx, req.NS)
		if err != nil {
			return err
		}
		if err := ss.applyTx(ctx, c, req.Tx); err != nil {
			return err
		}
		start := time.Now()
		text := sqlSelect(d.Engine, req, req.Size+1)
		skip := 0
		if d.Engine == "elasticsearch" {
			skip = req.Page * req.Size
		}
		rs := ss.execStmt(ctx, c, stmt{Text: text, Line: 1}, text, skip, req.Size)
		if rs[0].Error != "" {
			return errors.New(rs[0].Error)
		}
		info, _ := d.tableInfo(ctx, req.NS, req.Object)
		resp = dataResp{Query: sqlSelect(d.Engine, req, req.Size), Columns: rs[0].Columns, Rows: rs[0].Rows, HasMore: rs[0].HasMore, Ms: time.Since(start).Milliseconds(), TxOpen: c.inTx}
		if len(resp.Rows) > req.Size {
			resp.Rows, resp.HasMore = resp.Rows[:req.Size], true
		}
		if resp.Rows == nil {
			resp.Rows = [][]any{}
		}
		if info != nil {
			resp.Key = info.key()
			byName := map[string]tableColumn{}
			for _, tc := range info.Columns {
				byName[tc.Name] = tc
			}
			for i, col := range resp.Columns {
				if tc, ok := byName[col.Name]; ok {
					resp.Columns[i].Nullable = tc.Nullable
					resp.Columns[i].Default = tc.Default
					resp.Columns[i].Type = tc.Type
					resp.Columns[i].Key = tc.PK
				}
			}
		}
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, resp)
}

func (s *server) handleDataCount(w http.ResponseWriter, r *http.Request) {
	var req dataReq
	if !readJSON(w, r, &req) {
		return
	}
	ss, d, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	var n int64
	err = ss.run(r, func(ctx context.Context) error {
		if d.Engine == "mongodb" {
			var err error
			n, err = ss.mongoCount(ctx, req)
			return err
		}
		c, err := ss.applyNS(ctx, req.NS)
		if err != nil {
			return err
		}
		q := "SELECT COUNT(*) FROM " + qualified(d.Engine, req.NS, req.Object)
		if d.Engine != "elasticsearch" {
			q += " t"
		}
		if strings.TrimSpace(req.Filter) != "" {
			q += " WHERE " + req.Filter
		}
		return c.QueryRowContext(ctx, q).Scan(&n)
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]int64{"count": n})
}

type rowChange struct {
	Key map[string]any `json:"key"`
	Set map[string]any `json:"set"`
}

type submitReq struct {
	Session string           `json:"session"`
	DS      string           `json:"ds"`
	NS      []string         `json:"ns"`
	Object  string           `json:"object"`
	Tx      string           `json:"tx"`
	Updates []rowChange      `json:"updates"`
	Inserts []map[string]any `json:"inserts"`
	Deletes []rowChange      `json:"deletes"`
	Preview bool             `json:"preview"`
	Commit  bool             `json:"commit"`
}

type dml struct {
	sql     string
	args    []any
	preview string
	expect  bool // must affect exactly one row
}

func buildDML(engine string, req submitReq, order []string, hasKey bool, binaryCols map[string]bool) []dml {
	q := qualified(engine, req.NS, req.Object)
	var out []dml
	n := 0
	ph := func() string {
		n++
		return placeholder(engine, n)
	}
	// Text and UUID display types are views over bytes: send binary columns back as bytes.
	value := func(k string, v any) any {
		v = cellValue(v)
		s, ok := v.(string)
		if !ok || !binaryCols[k] {
			return v
		}
		if len(s) == 36 && s[8] == '-' && s[13] == '-' && s[18] == '-' && s[23] == '-' {
			if b, err := hex.DecodeString(strings.ReplaceAll(s, "-", "")); err == nil {
				return b
			}
		}
		return []byte(s)
	}
	where := func(key map[string]any, args *[]any, prev *[]string) string {
		var parts, pparts []string
		for _, k := range sortedKeys(key, order) {
			v := value(k, key[k])
			if v == nil {
				parts = append(parts, quoteIdent(engine, k)+" IS NULL")
				pparts = append(pparts, quoteIdent(engine, k)+" IS NULL")
				continue
			}
			parts = append(parts, quoteIdent(engine, k)+" = "+ph())
			pparts = append(pparts, quoteIdent(engine, k)+" = "+sqlLiteral(engine, v))
			*args = append(*args, v)
		}
		*prev = pparts
		return strings.Join(parts, " AND ")
	}
	limit := ""
	if !hasKey && engine == "mysql" {
		limit = " LIMIT 1"
	}
	for _, u := range req.Updates {
		n = 0
		var args []any
		var sets, psets []string
		for _, k := range sortedKeys(u.Set, order) {
			if isDefault(u.Set[k]) {
				sets = append(sets, quoteIdent(engine, k)+" = DEFAULT")
				psets = append(psets, quoteIdent(engine, k)+" = DEFAULT")
				continue
			}
			v := value(k, u.Set[k])
			if v == nil { // a nil parameter is typed nvarchar by SQL Server, which binary / GUID columns reject
				sets = append(sets, quoteIdent(engine, k)+" = NULL")
				psets = append(psets, quoteIdent(engine, k)+" = NULL")
				continue
			}
			sets = append(sets, quoteIdent(engine, k)+" = "+ph())
			psets = append(psets, quoteIdent(engine, k)+" = "+sqlLiteral(engine, v))
			args = append(args, v)
		}
		var pw []string
		w := where(u.Key, &args, &pw)
		out = append(out, dml{
			sql:     "UPDATE " + q + " SET " + strings.Join(sets, ", ") + " WHERE " + w + limit,
			args:    args,
			preview: "UPDATE " + q + " SET " + strings.Join(psets, ", ") + " WHERE " + strings.Join(pw, " AND ") + limit + ";",
			expect:  true,
		})
	}
	for _, ins := range req.Inserts {
		n = 0
		var cols, vals, pvals []string
		var args []any
		for _, k := range sortedKeys(ins, order) {
			if isDefault(ins[k]) {
				if engine == "sqlite" {
					continue
				}
				cols = append(cols, quoteIdent(engine, k))
				vals = append(vals, "DEFAULT")
				pvals = append(pvals, "DEFAULT")
				continue
			}
			v := value(k, ins[k])
			cols = append(cols, quoteIdent(engine, k))
			if v == nil {
				vals = append(vals, "NULL")
				pvals = append(pvals, "NULL")
				continue
			}
			vals = append(vals, ph())
			pvals = append(pvals, sqlLiteral(engine, v))
			args = append(args, v)
		}
		if len(cols) == 0 {
			s := "INSERT INTO " + q + " DEFAULT VALUES"
			switch engine {
			case "mysql":
				s = "INSERT INTO " + q + " () VALUES ()"
			case "oracle":
				var all, defs []string
				for _, c := range order {
					all, defs = append(all, quoteIdent(engine, c)), append(defs, "DEFAULT")
				}
				s = "INSERT INTO " + q + " (" + strings.Join(all, ", ") + ") VALUES (" + strings.Join(defs, ", ") + ")"
			}
			out = append(out, dml{sql: s, preview: s + ";"})
			continue
		}
		head := "INSERT INTO " + q + " (" + strings.Join(cols, ", ") + ") VALUES ("
		out = append(out, dml{sql: head + strings.Join(vals, ", ") + ")", args: args, preview: head + strings.Join(pvals, ", ") + ");"})
	}
	for _, del := range req.Deletes {
		n = 0
		var args []any
		var pw []string
		w := where(del.Key, &args, &pw)
		out = append(out, dml{sql: "DELETE FROM " + q + " WHERE " + w + limit, args: args, preview: "DELETE FROM " + q + " WHERE " + strings.Join(pw, " AND ") + limit + ";", expect: true})
	}
	return out
}

func (s *server) handleDataSubmit(w http.ResponseWriter, r *http.Request) {
	var req submitReq
	if !readJSON(w, r, &req) {
		return
	}
	ss, d, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	var resp struct {
		Statements []string `json:"statements"`
		TxOpen     bool     `json:"txOpen"`
		Ms         int64    `json:"ms"`
	}
	err = ss.run(r, func(ctx context.Context) error {
		if d.Engine == "mongodb" {
			stmts, err := ss.mongoSubmit(ctx, req)
			resp.Statements = stmts
			return err
		}
		info, _ := d.tableInfo(ctx, req.NS, req.Object)
		var order []string
		binaryCols := map[string]bool{}
		hasKey := false
		if info != nil {
			for _, c := range info.Columns {
				order = append(order, c.Name)
				if binaryType(strings.ToUpper(c.Type)) {
					binaryCols[c.Name] = true
				}
			}
			hasKey = len(info.key()) > 0
		}
		stmts := buildDML(d.Engine, req, order, hasKey, binaryCols)
		for _, st := range stmts {
			resp.Statements = append(resp.Statements, st.preview)
		}
		if req.Preview {
			return nil
		}
		start := time.Now()
		c, err := ss.applyNS(ctx, req.NS)
		if err != nil {
			return err
		}
		if err := ss.applyTx(ctx, c, req.Tx); err != nil {
			return err
		}
		auto := c.mode != "manual"
		if auto || (!c.inTx && !implicitTx(d.Engine)) {
			if err := c.beginTx(ctx, d.Engine); err != nil {
				return err
			}
			if !auto {
				c.inTx = true
			}
		}
		rollback := func(err error) error {
			if auto {
				c.endTx(context.Background(), d.Engine, false)
			}
			return err
		}
		for _, st := range stmts {
			n, err := execArgs(ctx, c, d.Engine, st.sql, st.args)
			if err != nil {
				msg, _ := sqlError(err, stmt{Text: st.sql})
				return rollback(fmt.Errorf("%s\n%s", msg, st.preview))
			}
			if st.expect && n != 1 {
				return rollback(fmt.Errorf("expected 1 row, %d affected — the row may have been changed or removed:\n%s", n, st.preview))
			}
		}
		if !auto {
			c.inTx = true
		}
		if auto {
			if err := c.endTx(ctx, d.Engine, true); err != nil {
				return err
			}
		} else if req.Commit {
			if _, err := c.ExecContext(ctx, "COMMIT"); err != nil {
				return err
			}
		}
		if auto || req.Commit {
			c.inTx = false
		}
		resp.TxOpen = c.inTx
		resp.Ms = time.Since(start).Milliseconds()
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, resp)
}

func execArgs(ctx context.Context, c *sqlConn, engine, q string, args []any) (int64, error) {
	if engine == "postgres" {
		var n int64
		err := c.Raw(func(dc any) error {
			tag, err := dc.(*stdlib.Conn).Conn().Exec(ctx, q, args...)
			n = tag.RowsAffected()
			return err
		})
		return n, err
	}
	res, err := c.ExecContext(ctx, q, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *server) handleDataCell(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DS     string         `json:"ds"`
		NS     []string       `json:"ns"`
		Object string         `json:"object"`
		Key    map[string]any `json:"key"`
		Column string         `json:"column"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil || d.Engine == "mongodb" || d.Engine == "redis" {
		writeErr(w, errors.New("not supported"))
		return
	}
	p, err := d.pool(r.Context(), dbKey(d.Engine, req.NS))
	if err != nil {
		writeErr(w, err)
		return
	}
	n := 0
	var parts []string
	var args []any
	for _, k := range sortedKeys(req.Key, nil) {
		v := cellValue(req.Key[k])
		if v == nil {
			parts = append(parts, quoteIdent(d.Engine, k)+" IS NULL")
			continue
		}
		n++
		parts = append(parts, quoteIdent(d.Engine, k)+" = "+placeholder(d.Engine, n))
		args = append(args, v)
	}
	q := "SELECT " + quoteIdent(d.Engine, req.Column) + " FROM " + fullName(d.Engine, req.NS, req.Object) + " WHERE " + strings.Join(parts, " AND ")
	switch d.Engine {
	case "sqlserver":
		q = "SELECT TOP 1" + q[len("SELECT"):]
	case "oracle":
		q += " FETCH FIRST 1 ROWS ONLY"
	default:
		q += " LIMIT 1"
	}
	rows, err := p.QueryContext(r.Context(), q, args...)
	if err != nil {
		writeErr(w, err)
		return
	}
	defer rows.Close()
	cts, _ := rows.ColumnTypes()
	if !rows.Next() {
		writeErr(w, errors.Join(rows.Err(), sql.ErrNoRows))
		return
	}
	var v any
	if err := rows.Scan(&v); err != nil {
		writeErr(w, err)
		return
	}
	switch x := v.(type) {
	case []byte:
		if d.Engine == "sqlserver" && len(cts) == 1 && cts[0].DatabaseTypeName() == "UNIQUEIDENTIFIER" && len(x) == 16 {
			writeJSON(w, map[string]any{"value": guid(x)})
		} else if utf8.Valid(x) && printable(x) {
			writeJSON(w, map[string]any{"value": string(x)})
		} else {
			writeJSON(w, map[string]any{"value": map[string]any{"$bin": x, "size": len(x)}})
		}
	default:
		writeJSON(w, map[string]any{"value": x})
	}
}

// editTarget makes console results of "SELECT … FROM one_table …" editable when the key columns are present.
// The SELECT list must prove that every result column is that physical column: aliases and expressions stay read-only.
var simpleSelectRe = regexp.MustCompile(`(?is)^\s*select\s+(.+?)\s+from\s+((?:[\w$]+|\x60[^\x60]+\x60|"[^"]+"|\[[^\]]+\])(?:\.(?:[\w$]+|\x60[^\x60]+\x60|"[^"]+"|\[[^\]]+\]))?)(?:\s+(?:as\s+)?(\w+))?\s*(?:where\b.*|order\s+by\b.*|limit\b.*|offset\b.*|fetch\b.*)?$`)

var complexRe = regexp.MustCompile(`(?i)\b(join|group\s+by|union|distinct|having|intersect|except)\b|,\s*[\w\x60"]+\s*(where|$)`)

var starRe = regexp.MustCompile(`(?i)^\s*(?:(?:[\w$]+|\x60[^\x60]+\x60|"[^"]+"|\[[^\]]+\])\s*\.\s*)?\*\s*$`)

var plainColRe = regexp.MustCompile(`(?i)^\s*(?:(?:[\w$]+|\x60[^\x60]+\x60|"[^"]+"|\[[^\]]+\])\s*\.\s*)?([\w$]+|\x60[^\x60]+\x60|"[^"]+"|\[[^\]]+\])\s*$`)

func (ss *session) editTarget(ctx context.Context, c *sqlConn, text string, cols []column) *editTarget {
	m := simpleSelectRe.FindStringSubmatch(text)
	if m == nil || complexRe.MatchString(text) {
		return nil
	}
	d := ss.ds
	// Without a plain SELECT list, a result column name can be an alias for any expression.
	if list := strings.TrimSpace(m[1]); !starRe.MatchString(list) {
		items := strings.Split(list, ",")
		if len(items) != len(cols) {
			return nil
		}
		for i, item := range items {
			p := plainColRe.FindStringSubmatch(item)
			if p == nil {
				return nil
			}
			name := strings.Trim(p[1], "\x60\"[]")
			if d.Engine == "oracle" && !strings.HasPrefix(p[1], "\"") {
				name = strings.ToUpper(name)
			}
			if name != cols[i].Name {
				return nil
			}
		}
	}
	parts := strings.Split(m[2], ".")
	for i, p := range parts {
		if d.Engine == "oracle" && !strings.HasPrefix(p, "\"") {
			p = strings.ToUpper(p) // unquoted Oracle names are stored in upper case
		}
		parts[i] = strings.Trim(p, "\x60\"[]")
	}
	ns := ss.currentNS(ctx, c)
	object := parts[len(parts)-1]
	if len(parts) == 2 {
		if d.Engine == "postgres" || d.Engine == "sqlserver" {
			ns = []string{nsAt(ns, 0), parts[0]}
		} else {
			ns = []string{parts[0]}
		}
	}
	info, err := d.tableInfo(ctx, ns, object)
	if err != nil || info == nil {
		return nil
	}
	key := info.key()
	if len(key) == 0 {
		return nil
	}
	have := map[string]bool{}
	for _, c := range cols {
		if have[c.Name] {
			return nil // duplicate names: ambiguous
		}
		have[c.Name] = true
	}
	tcols := map[string]bool{}
	for _, tc := range info.Columns {
		tcols[tc.Name] = true
	}
	for _, k := range key {
		if !have[k] {
			return nil
		}
	}
	for _, c := range cols {
		if !tcols[c.Name] {
			return nil // computed column
		}
	}
	return &editTarget{NS: ns, Object: object, Key: key}
}
