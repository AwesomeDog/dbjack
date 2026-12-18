package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	mssql "github.com/microsoft/go-mssqldb"
	"github.com/sijms/go-ora/v2/network"
)

type column struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Key      bool   `json:"key,omitempty"`
	Nullable bool   `json:"nullable,omitempty"`
	Default  string `json:"default,omitempty"`
}

type result struct {
	Statement   string      `json:"statement"`
	Line        int         `json:"line"`
	NS          []string    `json:"ns,omitempty"`
	Columns     []column    `json:"columns,omitempty"`
	Rows        [][]any     `json:"rows,omitempty"`
	Docs        []any       `json:"docs,omitempty"`
	Reply       any         `json:"reply,omitempty"`
	HasReply    bool        `json:"hasReply,omitempty"`
	HasMore     bool        `json:"hasMore,omitempty"`
	Refetchable bool        `json:"refetchable,omitempty"`
	Affected    *int64      `json:"affected,omitempty"`
	Tag         string      `json:"tag,omitempty"`
	Ms          int64       `json:"ms"`
	Messages    []message   `json:"messages,omitempty"`
	Error       string      `json:"error,omitempty"`
	ErrorLine   int         `json:"errorLine,omitempty"`
	DDL         bool        `json:"ddl,omitempty"`
	Edit        *editTarget `json:"edit,omitempty"`
	Explain     bool        `json:"explain,omitempty"`
}

type editTarget struct {
	NS     []string `json:"ns"`
	Object string   `json:"object"`
	Key    []string `json:"key"`
}

type execReq struct {
	Session  string   `json:"session"`
	DS       string   `json:"ds"`
	NS       []string `json:"ns"`
	Tx       string   `json:"tx"`
	Text     string   `json:"text"`
	Cursor   int      `json:"cursor"`
	SelFrom  int      `json:"selFrom"`
	SelTo    int      `json:"selTo"`
	Mode     string   `json:"mode"` // current | all | plan | analyse
	PageSize int      `json:"pageSize"`
	OnError  string   `json:"onError"` // stop | skip
}

type execResp struct {
	Results []result `json:"results"`
	NS      []string `json:"ns"`
	TxOpen  bool     `json:"txOpen"`
}

func (s *server) handleExec(w http.ResponseWriter, r *http.Request) {
	var req execReq
	if !readJSON(w, r, &req) {
		return
	}
	ss, d, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	if req.PageSize <= 0 {
		req.PageSize = 500
	}
	var resp execResp
	err = ss.run(r, func(ctx context.Context) error {
		var err error
		switch d.Engine {
		case "mongodb":
			resp, err = ss.execMongo(ctx, req)
		case "redis":
			resp, err = ss.execRedis(ctx, req)
		default:
			resp, err = ss.execSQL(ctx, req)
		}
		return err
	})
	if req.Session == "" {
		ss.close()
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, resp)
}

func (ss *session) execSQL(ctx context.Context, req execReq) (execResp, error) {
	d := ss.ds
	stmts := chooseStatements(req, d.Engine, func(t string) []stmt { return splitAll(t, d.Engine) })
	c, err := ss.applyNS(ctx, req.NS)
	if err != nil {
		return execResp{}, err
	}
	if err := ss.applyTx(ctx, c, req.Tx); err != nil {
		return execResp{}, err
	}
	resp := execResp{Results: []result{}}
	ns := req.NS
	for _, st := range stmts {
		if ss.wasCanceled() {
			break
		}
		var rs []result
		if req.Mode == "plan" || req.Mode == "analyse" {
			if rs, err = ss.explainStmt(ctx, c, st, req.Mode, req.PageSize); err != nil {
				return execResp{}, err
			}
			for i := range rs {
				rs[i].Explain = true
			}
		} else {
			rs = ss.execStmt(ctx, c, st, st.Text, 0, req.PageSize)
			// Only console results need an editable target; the Data Editor resolves its own key.
			if len(rs) == 1 && len(rs[0].Rows) > 0 && firstWord(st.Text) == "SELECT" && d.Engine != "elasticsearch" {
				rs[0].Edit = ss.editTarget(ctx, c, st.Text, rs[0].Columns)
			}
		}
		for i := range rs {
			rs[i].NS = ns
		}
		resp.Results = append(resp.Results, rs...)
		// A statement in the batch can switch database / schema for the following ones.
		word, low := firstWord(st.Text), strings.ToLower(st.Text)
		if word == "USE" || strings.Contains(low, "search_path") || strings.Contains(low, "current_schema") {
			ns = ss.currentNS(ctx, c)
		}
		failed := len(rs) > 0 && rs[len(rs)-1].Error != ""
		// Reuse execStmt's classification, so the server cache and the Explorer
		// invalidate on exactly the same statements.
		for _, r := range rs {
			if r.DDL && r.Error == "" {
				d.clearMeta()
				break
			}
		}
		if failed && isBadConn(rs[len(rs)-1].Error) {
			ss.dropConn(ss.db)
			break
		}
		if failed && req.OnError != "skip" {
			break
		}
		if ctx.Err() != nil || ss.wasCanceled() {
			break
		}
	}
	if ss.conns[ss.db] == c {
		resp.NS = ss.currentNS(ctx, c)
		resp.TxOpen = c.inTx
	}
	return resp, nil
}

func isBadConn(msg string) bool {
	return strings.Contains(msg, driver.ErrBadConn.Error()) || strings.Contains(msg, "connection is already closed") || strings.Contains(msg, "invalid connection")
}

// explainStmt runs Explain Plan / Explain Analyse for one statement.
func (ss *session) explainStmt(ctx context.Context, c *sqlConn, st stmt, mode string, pageSize int) ([]result, error) {
	switch ss.ds.Engine {
	case "sqlserver":
		set := map[string]string{"plan": "SHOWPLAN_XML", "analyse": "STATISTICS XML"}[mode]
		if _, err := c.ExecContext(ctx, "SET "+set+" ON"); err != nil {
			return nil, err
		}
		defer c.ExecContext(context.Background(), "SET "+set+" OFF")
		ss.plan = true // DML too: the plan comes back as rows
		defer func() { ss.plan = false }()
		return ss.execStmt(ctx, c, st, st.Text, 0, pageSize), nil
	case "oracle":
		if mode == "analyse" {
			return nil, errors.New("Explain Analyse is not supported by Oracle")
		}
		if _, err := c.ExecContext(ctx, "EXPLAIN PLAN FOR "+st.Text); err != nil {
			r := result{Statement: st.Text, Line: st.Line}
			r.Error, r.ErrorLine = sqlError(err, st)
			return []result{r}, nil
		}
		rs := ss.execStmt(ctx, c, st, "SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY())", 0, -1)
		if len(rs) == 1 && rs[0].Error == "" { // one text cell, shown as Text
			var lines []string
			for _, r := range rs[0].Rows {
				lines = append(lines, fmt.Sprint(r[0]))
			}
			rs[0].Rows = [][]any{{strings.Join(lines, "\n")}}
		}
		return rs, nil
	}
	text, err := ss.ds.explain(mode, st.Text)
	if err != nil {
		return nil, err
	}
	return ss.execStmt(ctx, c, st, text, 0, pageSize), nil
}

func (d *dataSource) explain(mode, text string) (string, error) {
	switch d.Engine {
	case "elasticsearch":
		if mode == "analyse" {
			return "", errors.New("Explain Analyse is not supported by Elasticsearch")
		}
		return "EXPLAIN (PLAN EXECUTABLE) " + text, nil
	case "mysql":
		if mode == "plan" {
			return "EXPLAIN " + text, nil
		}
		if d.isMariaDB() {
			return "ANALYZE " + text, nil
		}
		return "EXPLAIN ANALYZE " + text, nil
	case "postgres":
		if mode == "plan" {
			return "EXPLAIN (FORMAT JSON) " + text, nil
		}
		return "EXPLAIN (ANALYZE, FORMAT JSON) " + text, nil
	default:
		if mode == "analyse" {
			return "", errors.New("Explain Analyse is not supported by SQLite")
		}
		return "EXPLAIN QUERY PLAN " + text, nil
	}
}

var queryWords = map[string]bool{"EXEC": true, "EXECUTE": true, "SELECT": true, "WITH": true, "SHOW": true, "DESCRIBE": true, "DESC": true, "EXPLAIN": true, "VALUES": true, "TABLE": true, "PRAGMA": true, "CALL": true, "HELP": true, "CHECK": true, "OPTIMIZE": true, "REPAIR": true, "CHECKSUM": true, "ANALYZE": true}

var refetchWords = map[string]bool{"SELECT": true, "WITH": true, "SHOW": true, "DESCRIBE": true, "DESC": true, "VALUES": true, "TABLE": true, "PRAGMA": true}

// dmlWords run through Exec on SQL Server to get the affected row count (everything else may return rows).
var dmlWords = map[string]bool{"INSERT": true, "UPDATE": true, "DELETE": true, "MERGE": true}

var ddlWords = map[string]bool{"CREATE": true, "ALTER": true, "DROP": true, "RENAME": true, "TRUNCATE": true, "COMMENT": true}

var returningRe = regexp.MustCompile(`(?i)\breturning\b|\boutput\s+(inserted|deleted)\b`)

// execStmt runs one statement; skip/limit page through rows (limit < 0 = all).
func (ss *session) execStmt(ctx context.Context, c *sqlConn, st stmt, text string, skip, limit int) []result {
	d := ss.ds
	word := firstWord(text)
	// DDL marks structural changes (Explorer refresh); TRUNCATE only removes rows,
	// while SQL Server sp_rename is an EXEC with no DDL keyword.
	ddl := (ddlWords[word] && word != "TRUNCATE") || strings.Contains(strings.ToLower(st.Text), "sp_rename")
	base := result{Statement: st.Text, Line: st.Line, DDL: ddl, Refetchable: refetchWords[firstWord(st.Text)]}
	start := time.Now()
	fail := func(err error) []result {
		r := base
		r.Error, r.ErrorLine = sqlError(err, st)
		r.Ms = time.Since(start).Milliseconds()
		return []result{r}
	}
	if err := ss.beforeStmt(ctx, c, word); err != nil {
		return fail(err)
	}
	var out []result
	if d.Engine == "postgres" {
		err := c.Raw(func(dc any) error {
			pc := dc.(*stdlib.Conn).Conn()
			var msgs []message
			pid := pc.PgConn().PID()
			notices.Store(pid, &msgs)
			defer notices.Delete(pid)
			r := base
			rows, err := pc.Query(ctx, text)
			if err != nil {
				return err
			}
			fields := rows.FieldDescriptions()
			oids := make([]uint32, len(fields))
			for i, f := range fields {
				oids[i] = f.DataTypeOID
				r.Columns = append(r.Columns, column{Name: f.Name})
			}
			n := 0
			for rows.Next() {
				if n < skip {
					n++
					continue
				}
				if limit >= 0 && n-skip >= limit {
					r.HasMore = true
					break
				}
				raw := rows.RawValues()
				row := make([]any, len(raw))
				for i, v := range raw {
					row[i] = pgCell(v, oids[i])
				}
				r.Rows = append(r.Rows, row)
				n++
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			tag := rows.CommandTag()
			r.Tag = tag.String()
			if len(fields) == 0 {
				if tag.Insert() || tag.Update() || tag.Delete() || strings.HasPrefix(r.Tag, "MERGE") || strings.HasPrefix(r.Tag, "COPY") || strings.HasPrefix(r.Tag, "SELECT") {
					a := tag.RowsAffected()
					r.Affected = &a
				}
			}
			for i, oid := range oids {
				r.Columns[i].Type = d.pgTypeName(ctx, pc, oid)
			}
			r.Messages = msgs
			r.Ms = time.Since(start).Milliseconds()
			out = append(out, r)
			return nil
		})
		if err != nil {
			return fail(err)
		}
	} else if queryWords[word] || d.Engine == "elasticsearch" || (d.Engine == "sqlserver" && (ss.plan || !ddlWords[word] && !dmlWords[word])) || (d.Engine != "oracle" && returningRe.MatchString(text)) {
		rows, err := c.QueryContext(ctx, text)
		if err != nil {
			return fail(err)
		}
		for {
			r := base
			cols, data, more, err := readRows(rows, d.Engine, skip, limit)
			if err != nil {
				rows.Close()
				return append(out, fail(err)...)
			}
			r.Columns, r.Rows, r.HasMore = cols, data, more
			r.Ms = time.Since(start).Milliseconds()
			if len(cols) > 0 || len(out) == 0 {
				out = append(out, r)
			}
			if more || !rows.NextResultSet() {
				break
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return append(out, fail(err)...)
		}
	} else {
		res, err := c.ExecContext(ctx, text)
		if err != nil {
			return fail(err)
		}
		r := base
		if n, err := res.RowsAffected(); err == nil && (word == "INSERT" || word == "UPDATE" || word == "DELETE" || word == "REPLACE" || word == "MERGE" || word == "LOAD") {
			r.Affected = &n
		}
		r.Ms = time.Since(start).Milliseconds()
		out = append(out, r)
	}
	afterStmt(c, word, d.Engine)
	if d.Engine == "mysql" && word != "SHOW" && len(out) > 0 {
		out[len(out)-1].Messages = mysqlWarnings(ctx, c)
	}
	return out
}

func mysqlWarnings(ctx context.Context, c *sqlConn) []message {
	rows, err := c.QueryContext(ctx, "SHOW WARNINGS")
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []message
	for rows.Next() {
		var level, msg string
		var code int
		if rows.Scan(&level, &code, &msg) == nil {
			out = append(out, message{Level: level, Text: fmt.Sprintf("[%d] %s", code, msg)})
		}
	}
	return out
}

func readRows(rows *sql.Rows, engine string, skip, limit int) ([]column, [][]any, bool, error) {
	cts, err := rows.ColumnTypes()
	if err != nil {
		return nil, nil, false, err
	}
	cols := make([]column, len(cts))
	types := make([]string, len(cts))
	for i, ct := range cts {
		types[i] = ct.DatabaseTypeName()
		cols[i] = column{Name: ct.Name(), Type: strings.ToLower(types[i])}
	}
	var data [][]any
	vals := make([]any, len(cts))
	ptrs := make([]any, len(cts))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	n := 0
	more := false
	for rows.Next() {
		if n < skip {
			n++
			continue
		}
		if limit >= 0 && n-skip >= limit {
			more = true
			break
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, nil, false, err
		}
		row := make([]any, len(vals))
		for i, v := range vals {
			row[i] = sqlCell(v, types[i], engine)
		}
		data = append(data, row)
		n++
	}
	return cols, data, more, rows.Err()
}

func sqlCell(v any, typ, engine string) any {
	t := strings.ToUpper(typ)
	switch x := v.(type) {
	case nil:
		return nil
	case []byte:
		// Detect mode: 16-byte binary values are shown as UUIDs before text detection.
		if len(x) == 16 && (t == "" || t == "BYTEA" || binaryType(t)) && t != "BIT" && t != "GEOMETRY" {
			return uuid(x)
		}
		if engine == "mysql" {
			switch {
			case strings.Contains(t, "INT") || t == "YEAR":
				if n, err := strconv.ParseInt(string(x), 10, 64); err == nil {
					return intCell(n)
				}
				return string(x)
			case t == "FLOAT" || t == "DOUBLE":
				if f, err := strconv.ParseFloat(string(x), 64); err == nil {
					return floatCell(f)
				}
			case strings.Contains(t, "BLOB") || strings.Contains(t, "BINARY") || t == "BIT" || t == "GEOMETRY":
				if t != "BIT" && t != "GEOMETRY" && printable(x) {
					return strCell(string(x))
				}
				return binCell(x)
			}
			return strCell(string(x))
		}
		if engine == "sqlserver" && t == "UNIQUEIDENTIFIER" && len(x) == 16 {
			return guid(x)
		}
		if printable(x) {
			return strCell(string(x))
		}
		return binCell(x)
	case string:
		if engine == "oracle" && t == "NUMBER" {
			if n, err := strconv.ParseInt(x, 10, 64); err == nil {
				return intCell(n)
			}
		}
		return strCell(x)
	case int64:
		return intCell(x)
	case float64:
		return floatCell(x)
	case bool:
		return x
	case time.Time:
		if t == "DATE" && engine != "oracle" {
			return x.Format("2006-01-02")
		}
		if x.Location() == time.UTC || engine == "oracle" && (t == "DATE" || t == "TIMESTAMP") {
			return x.Format("2006-01-02 15:04:05.999999999")
		}
		return x.Format("2006-01-02 15:04:05.999999999 -07:00")
	default:
		return fmt.Sprint(x)
	}
}

// binaryType reports declared binary column types.
func binaryType(t string) bool {
	return strings.Contains(t, "BLOB") || strings.Contains(t, "BINARY") || t == "RAW" || t == "LONG RAW" || t == "IMAGE" || t == "BFILE"
}

// uuid formats 16 binary bytes as a big-endian UUID.
func uuid(b []byte) string {
	return fmt.Sprintf("%X-%X-%X-%X-%X", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// guid formats a SQL Server UNIQUEIDENTIFIER (first three groups little-endian).
func guid(b []byte) string {
	return fmt.Sprintf("%X-%X-%X-%X-%X", []byte{b[3], b[2], b[1], b[0]}, []byte{b[5], b[4]}, []byte{b[7], b[6]}, b[8:10], b[10:])
}

// pgCell converts a text-format value.
func pgCell(v []byte, oid uint32) any {
	if v == nil {
		return nil
	}
	switch oid {
	case 16:
		return string(v) == "t"
	case 20, 21, 23, 26:
		if n, err := strconv.ParseInt(string(v), 10, 64); err == nil {
			return intCell(n)
		}
	case 700, 701:
		if f, err := strconv.ParseFloat(string(v), 64); err == nil {
			return floatCell(f)
		}
	case 17:
		if b, err := hex.DecodeString(strings.TrimPrefix(string(v), "\\x")); err == nil {
			return binCell(b)
		}
	}
	return strCell(string(v))
}

func (d *dataSource) pgTypeName(ctx context.Context, pc *pgx.Conn, oid uint32) string {
	if v, ok := d.pgTypes.Load(oid); ok {
		return v.(string)
	}
	name := ""
	if t, ok := pc.TypeMap().TypeForOID(oid); ok {
		name = t.Name
	} else if err := pc.QueryRow(ctx, "SELECT format_type($1::oid, NULL)", oid).Scan(&name); err != nil {
		return fmt.Sprintf("oid %d", oid)
	}
	d.pgTypes.Store(oid, name)
	return name
}

var mysqlLineRe = regexp.MustCompile(`at line (\d+)`)

func sqlError(err error, st stmt) (string, int) {
	var me *mysql.MySQLError
	var pe *pgconn.PgError
	var se mssql.Error
	var oe *network.OracleError
	switch {
	case errors.As(err, &se):
		line := st.Line
		if se.LineNo > 0 {
			line = st.Line + int(se.LineNo) - 1
		}
		msg := fmt.Sprintf("[%d] %s", se.Number, se.Message)
		if se.ProcName != "" {
			msg += "\n  Procedure: " + se.ProcName
		}
		return msg, line
	case errors.As(err, &oe):
		line := st.Line
		rs := []rune(st.Text)
		if p := min(oe.ErrPos(), len(rs)); p > 0 {
			line = st.Line + strings.Count(string(rs[:p]), "\n")
		}
		msg, _, _ := strings.Cut(oe.Error(), "\n error occur at position")
		return strings.TrimSpace(msg), line
	case errors.As(err, &me):
		line := st.Line
		if m := mysqlLineRe.FindStringSubmatch(me.Message); m != nil {
			n, _ := strconv.Atoi(m[1])
			line = st.Line + n - 1
		}
		return fmt.Sprintf("[%s][%d] %s", string(me.SQLState[:]), me.Number, me.Message), line
	case errors.As(err, &pe):
		msg := fmt.Sprintf("[%s] %s: %s", pe.Code, pe.Severity, pe.Message)
		if pe.Detail != "" {
			msg += "\n  Detail: " + pe.Detail
		}
		if pe.Hint != "" {
			msg += "\n  Hint: " + pe.Hint
		}
		if pe.Where != "" {
			msg += "\n  Where: " + pe.Where
		}
		line := st.Line
		if pe.Position > 0 {
			rs := []rune(st.Text)
			if p := min(int(pe.Position)-1, len(rs)); p > 0 {
				line = st.Line + strings.Count(string(rs[:p]), "\n")
			}
			msg += fmt.Sprintf("\n  Position: %d", pe.Position)
		}
		return msg, line
	case errors.Is(err, context.Canceled):
		return "Execution cancelled", st.Line
	}
	return err.Error(), st.Line
}

type fetchReq struct {
	Session   string   `json:"session"`
	DS        string   `json:"ds"`
	NS        []string `json:"ns"`
	Statement string   `json:"statement"`
	Offset    int      `json:"offset"`
	Limit     int      `json:"limit"`
	Explain   bool     `json:"explain"`
}

func (s *server) handleFetch(w http.ResponseWriter, r *http.Request) {
	var req fetchReq
	if !readJSON(w, r, &req) {
		return
	}
	ss, d, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	var res result
	err = ss.run(r, func(ctx context.Context) error {
		switch d.Engine {
		case "mongodb":
			res = ss.fetchMongo(ctx, req)
			return nil
		case "redis":
			return errors.New("not supported for Redis")
		}
		if !refetchWords[firstWord(req.Statement)] {
			return errors.New("only read statements can be fetched again; use Execute to File for the complete result")
		}
		c, err := ss.applyNS(ctx, req.NS)
		if err != nil {
			return err
		}
		rs := ss.execStmt(ctx, c, stmt{Text: req.Statement, Line: 1}, req.Statement, req.Offset, req.Limit)
		if len(rs) == 1 && len(rs[0].Rows) > 0 && firstWord(req.Statement) == "SELECT" && d.Engine != "elasticsearch" {
			rs[0].Edit = ss.editTarget(ctx, c, req.Statement, rs[0].Columns)
		}
		res = rs[0]
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, res)
}
