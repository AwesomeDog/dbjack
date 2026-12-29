package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Elasticsearch is reached through ES SQL (read-only, like DataGrip's JDBC driver), wrapped as a
// database/sql driver so the SQL paths (Query Console, Data Editor, export) serve it unchanged.

type esConnector struct{ d *dataSource }

func (c esConnector) Connect(context.Context) (driver.Conn, error) { return &esConn{c.d}, nil }
func (c esConnector) Driver() driver.Driver                        { return esDriver{} }

type esDriver struct{}

func (esDriver) Open(string) (driver.Conn, error) { return nil, errors.New("use esConnector") }

type esConn struct{ d *dataSource }

var errReadOnly = errors.New("Elasticsearch SQL is read-only")

func (c *esConn) Prepare(q string) (driver.Stmt, error) { return &esStmt{c, q}, nil }
func (c *esConn) Close() error                          { return nil }
func (c *esConn) Begin() (driver.Tx, error) {
	return nil, errors.New("Elasticsearch has no transactions")
}

func (c *esConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	// Multi-valued fields return their first value, as the JDBC driver (DataGrip) does by default.
	body := map[string]any{"query": q, "fetch_size": 1000, "field_multi_value_leniency": true}
	if len(args) > 0 {
		params := make([]any, len(args))
		for i, a := range args {
			params[i] = a.Value
		}
		body["params"] = params
	}
	var res esResult
	if err := c.d.esDo(ctx, "POST", "/_sql?format=json", body, &res); err != nil {
		return nil, err
	}
	return &esRows{ctx: ctx, d: c.d, cols: res.Columns, rows: res.Rows, cursor: res.Cursor}, nil
}

type esStmt struct {
	c *esConn
	q string
}

func (s *esStmt) Close() error                               { return nil }
func (s *esStmt) NumInput() int                              { return -1 }
func (s *esStmt) Exec([]driver.Value) (driver.Result, error) { return nil, errReadOnly }
func (s *esStmt) Query(args []driver.Value) (driver.Rows, error) {
	named := make([]driver.NamedValue, len(args))
	for i, a := range args {
		named[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
	}
	return s.c.QueryContext(context.Background(), s.q, named)
}

type esResult struct {
	Columns []struct{ Name, Type string } `json:"columns"`
	Rows    [][]any                       `json:"rows"`
	Cursor  string                        `json:"cursor"`
}

type esRows struct {
	ctx    context.Context
	d      *dataSource
	cols   []struct{ Name, Type string }
	rows   [][]any
	cursor string
	i      int
}

func (r *esRows) Columns() []string {
	out := make([]string, len(r.cols))
	for i, c := range r.cols {
		out[i] = c.Name
	}
	return out
}

func (r *esRows) ColumnTypeDatabaseTypeName(i int) string { return strings.ToUpper(r.cols[i].Type) }

func (r *esRows) Close() error {
	if r.cursor == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := r.d.esDo(ctx, "POST", "/_sql/close", map[string]any{"cursor": r.cursor}, nil)
	r.cursor = ""
	return err
}

func (r *esRows) Next(dest []driver.Value) error {
	for r.i >= len(r.rows) {
		if r.cursor == "" {
			return io.EOF
		}
		var res esResult
		if err := r.d.esDo(r.ctx, "POST", "/_sql?format=json", map[string]any{"cursor": r.cursor}, &res); err != nil {
			return err
		}
		r.rows, r.cursor, r.i = res.Rows, res.Cursor, 0
	}
	row := r.rows[r.i]
	r.i++
	for j := range dest {
		switch x := row[j].(type) {
		case json.Number:
			if n, err := x.Int64(); err == nil {
				dest[j] = n
			} else {
				dest[j], _ = x.Float64()
			}
		case string, bool, nil:
			dest[j] = x
		default: // geo points, arrays…
			b, _ := json.Marshal(x)
			dest[j] = string(b)
		}
	}
	return nil
}

func (d *dataSource) esClient() (*http.Client, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.es != nil {
		return d.es, nil
	}
	cfg, err := uriTLS(d.uri.Query())
	if err != nil {
		return nil, err
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = cfg
	d.es = &http.Client{Transport: tr}
	return d.es, nil
}

// uriTLS reads the tlsCAFile / tlsInsecure URI parameters (Elasticsearch, Kafka).
func uriTLS(q url.Values) (*tls.Config, error) {
	cfg := &tls.Config{InsecureSkipVerify: q.Get("tlsInsecure") == "true"}
	if f := q.Get("tlsCAFile"); f != "" {
		pem, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		cfg.RootCAs = x509.NewCertPool()
		if !cfg.RootCAs.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("tlsCAFile %s: no certificates found", f)
		}
	}
	return cfg, nil
}

// esDo sends a JSON request to the cluster; out receives the decoded response (numbers as json.Number).
func (d *dataSource) esDo(ctx context.Context, method, path string, body, out any) error {
	c, err := d.esClient()
	if err != nil {
		return err
	}
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	base := *d.uri
	base.User, base.RawQuery, base.Path = nil, "", strings.TrimRight(base.Path, "/")
	req, err := http.NewRequestWithContext(ctx, method, base.String()+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if u := d.uri.User; u != nil {
		p, _ := u.Password()
		req.SetBasicAuth(u.Username(), p)
	}
	if k := d.uri.Query().Get("api_key"); k != "" {
		req.Header.Set("Authorization", "ApiKey "+k)
	}
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(resp.Body)
		var e struct {
			Error struct{ Type, Reason string } `json:"error"`
		}
		if json.Unmarshal(raw, &e) == nil && e.Error.Reason != "" {
			return fmt.Errorf("[%s] %s", e.Error.Type, e.Error.Reason)
		}
		return fmt.Errorf("%s: %s", resp.Status, strings.TrimSpace(string(raw)))
	}
	if out == nil {
		return nil
	}
	dec := json.NewDecoder(resp.Body)
	dec.UseNumber()
	return dec.Decode(out)
}

// esInfo returns the version and caches the cluster name (the only namespace).
func (d *dataSource) esInfo(ctx context.Context) (string, error) {
	var res struct {
		ClusterName string                  `json:"cluster_name"`
		Version     struct{ Number string } `json:"version"`
	}
	if err := d.esDo(ctx, "GET", "/", nil, &res); err != nil {
		return "", err
	}
	d.mu.Lock()
	d.esCluster = res.ClusterName
	d.mu.Unlock()
	return "Elasticsearch " + res.Version.Number, nil
}

func (d *dataSource) esClusterName(ctx context.Context) (string, error) {
	d.mu.Lock()
	name := d.esCluster
	d.mu.Unlock()
	if name != "" {
		return name, nil
	}
	_, err := d.esInfo(ctx)
	d.mu.Lock()
	name = d.esCluster
	d.mu.Unlock()
	return name, err
}

// esStats returns index → hover text from _cat/indices.
func (d *dataSource) esStats(ctx context.Context) map[string]string {
	var rows []map[string]string
	if err := d.esDo(ctx, "GET", "/_cat/indices?format=json&bytes=b&h=index,docs.count,store.size", nil, &rows); err != nil {
		return nil
	}
	out := map[string]string{}
	for _, r := range rows {
		var size int64
		fmt.Sscan(r["store.size"], &size)
		out[r["index"]] = fmt.Sprintf("%s docs · %s (statistics)", r["docs.count"], human(size))
	}
	return out
}

// esDDL shows the index mapping as the request that would create it.
func (d *dataSource) esDDL(ctx context.Context, index string) (string, error) {
	var res map[string]json.RawMessage
	if err := d.esDo(ctx, "GET", "/"+index+"/_mapping", nil, &res); err != nil {
		return "", err
	}
	var b strings.Builder
	for name, m := range res {
		var pretty bytes.Buffer
		json.Indent(&pretty, m, "", "  ")
		b.WriteString("PUT /" + name + "\n" + pretty.String() + "\n")
	}
	return b.String(), nil
}
func esObjects(ctx context.Context, d *dataSource, p *sql.DB, ns []string) ([]node, error) {
	rows, err := queryStrings(ctx, p, "SHOW TABLES")
	if err != nil {
		return nil, err
	}
	stats := d.esStats(ctx)
	var tables, views []node
	for _, r := range rows { // catalog, name, type, kind
		n := node{Kind: "table", Name: r[1], NS: ns, Object: r[1], Hover: stats[r[1]]}
		if r[2] == "VIEW" {
			n.Kind, n.Detail = "view", strings.ToLower(r[3])
			views = append(views, n)
			continue
		}
		tables = append(tables, n)
	}
	return []node{folder("tables", ns, "", tables), folder("views", ns, "", views)}, nil
}

func esTableInfo(ctx context.Context, p *sql.DB, table string, t *tableInfo) error {
	rows, err := queryStrings(ctx, p, "SHOW COLUMNS IN "+quoteIdent("elasticsearch", table))
	if err != nil {
		return err
	}
	t.Kind = "table"
	for _, r := range rows { // column, type, mapping
		t.Columns = append(t.Columns, tableColumn{Name: r[0], Type: r[2], Nullable: true})
	}
	return nil
}
