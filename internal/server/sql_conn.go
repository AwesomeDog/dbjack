package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	mssql "github.com/microsoft/go-mssqldb"
	goora "github.com/sijms/go-ora/v2"
	_ "modernc.org/sqlite"
)

// oraConnector sets ISO date formats on every Oracle connection, so dates typed into the grid or
// imported from files convert the same way they are displayed.
type oraConnector struct{ driver.Connector }

func (c oraConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	_, err = conn.(driver.ExecerContext).ExecContext(ctx, "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'", nil)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

var notices sync.Map // pg backend pid -> *[]message

type message struct {
	Level string `json:"level"`
	Text  string `json:"text"`
}

func (d *dataSource) pool(ctx context.Context, db string) (*sql.DB, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.Engine == "postgres" && db == "" {
		cfg, err := pgx.ParseConfig(d.raw)
		if err != nil {
			return nil, err
		}
		db = cfg.Database
	}
	if p := d.pools[db]; p != nil {
		return p, nil
	}
	var p *sql.DB
	switch d.Engine {
	case "mysql":
		cfg, err := d.mysqlConfig()
		if err != nil {
			return nil, err
		}
		conn, err := mysql.NewConnector(cfg)
		if err != nil {
			return nil, err
		}
		p = sql.OpenDB(conn)
	case "postgres":
		cfg, err := pgx.ParseConfig(d.raw)
		if err != nil {
			return nil, err
		}
		if db != "" {
			cfg.Database = db
		}
		cfg.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
		cfg.OnNotice = func(c *pgconn.PgConn, n *pgconn.Notice) {
			if v, ok := notices.Load(c.PID()); ok {
				m := v.(*[]message)
				*m = append(*m, message{Level: n.Severity, Text: n.Message})
			}
		}
		p = stdlib.OpenDB(*cfg)
	case "sqlite":
		dsn := d.raw
		// A missing file must not silently become an empty database (and a green Test Connection).
		// Explicit in-memory / create-mode URIs keep their meaning.
		if p := filePath(d.uri); !strings.Contains(p, ":memory:") && !strings.Contains(dsn, "mode=memory") && !strings.Contains(dsn, "mode=rwc") {
			if _, err := os.Stat(p); err != nil {
				abs, _ := filepath.Abs(p)
				return nil, fmt.Errorf("SQLite file %s does not exist (from %s; relative paths resolve against the dbjack working directory): %w", abs, d.Origin, err)
			}
		}
		// mode=rw is the second guard if the file disappears between the stat above and the open.
		if !strings.Contains(dsn, "mode=") && !strings.Contains(dsn, ":memory:") {
			if strings.Contains(dsn, "?") {
				dsn += "&mode=rw"
			} else {
				dsn += "?mode=rw"
			}
		}
		if !strings.Contains(dsn, "busy_timeout") {
			if strings.Contains(dsn, "?") {
				dsn += "&_pragma=busy_timeout(5000)"
			} else {
				dsn += "?_pragma=busy_timeout(5000)"
			}
		}
		var err error
		if p, err = sql.Open("sqlite", dsn); err != nil {
			return nil, err
		}
	case "sqlserver":
		conn, err := mssql.NewConnector(d.raw)
		if err != nil {
			return nil, err
		}
		p = sql.OpenDB(conn)
	case "oracle":
		p = sql.OpenDB(oraConnector{goora.NewConnector(d.raw)})
	case "elasticsearch":
		p = sql.OpenDB(esConnector{d})
	}
	if p == nil { // a Redis / Mongo source hit a SQL-only endpoint
		return nil, fmt.Errorf("%s has no SQL connection pool", d.Engine)
	}
	p.SetConnMaxIdleTime(5 * time.Minute)
	d.pools[db] = p
	return p, nil
}

func (d *dataSource) mysqlConfig() (*mysql.Config, error) {
	host := d.uri.Host
	if d.uri.Port() == "" {
		host += ":3306"
	}
	cfg, err := mysql.ParseDSN("tcp(" + host + ")/" + strings.TrimPrefix(d.uri.Path, "/") + "?" + d.uri.RawQuery)
	if err != nil {
		return nil, err
	}
	if d.uri.User != nil {
		cfg.User = d.uri.User.Username()
		cfg.Passwd, _ = d.uri.User.Password()
	}
	cfg.ClientFoundRows = true
	cfg.MultiStatements = false
	return cfg, nil
}

func (d *dataSource) serverVersion(ctx context.Context) (string, error) {
	db, err := d.pool(ctx, "")
	if err != nil {
		return "", err
	}
	var v string
	switch d.Engine {
	case "mysql":
		err = db.QueryRowContext(ctx, "SELECT VERSION()").Scan(&v)
		if strings.Contains(strings.ToLower(v), "mariadb") {
			d.mu.Lock()
			d.flavor = "mariadb"
			d.mu.Unlock()
			return "MariaDB " + v, err
		}
		return "MySQL " + v, err
	case "postgres":
		err = db.QueryRowContext(ctx, "SHOW server_version").Scan(&v)
		return "PostgreSQL " + v, err
	case "sqlserver":
		var ed string
		err = db.QueryRowContext(ctx, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), CAST(SERVERPROPERTY('Edition') AS nvarchar(128))").Scan(&v, &ed)
		return "SQL Server " + v + " (" + ed + ")", err
	case "oracle":
		err = db.QueryRowContext(ctx, "SELECT version FROM product_component_version WHERE product LIKE 'Oracle%' AND ROWNUM = 1").Scan(&v)
		return "Oracle " + v, err
	case "elasticsearch":
		return d.esInfo(ctx)
	default:
		err = db.QueryRowContext(ctx, "SELECT sqlite_version()").Scan(&v)
		return "SQLite " + v, err
	}
}

// ensureVersion caches the version string. serverVersion queries through pool(), which
// takes d.mu, so the query must run without the lock held.
func (d *dataSource) ensureVersion(ctx context.Context) {
	d.mu.Lock()
	cached := d.version != ""
	d.mu.Unlock()
	if cached {
		return
	}
	v, err := d.serverVersion(ctx)
	if err != nil {
		return
	}
	d.mu.Lock()
	if d.version == "" {
		d.version = v
	}
	d.mu.Unlock()
}

func (d *dataSource) isMariaDB() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.flavor == "mariadb"
}

// sqlCancel cancels the statement running on a session connection from another connection.
func (d *dataSource) sqlCancel(db string, id int64) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	p, err := d.pool(ctx, db)
	if err != nil {
		return "cancel failed: " + err.Error()
	}
	if d.Engine == "mysql" {
		if _, err := p.ExecContext(ctx, fmt.Sprintf("KILL QUERY %d", id)); err != nil {
			return "cancel failed: " + err.Error()
		}
		return fmt.Sprintf("KILL QUERY %d", id)
	}
	var ok bool
	if err := p.QueryRowContext(ctx, "SELECT pg_cancel_backend($1)", id).Scan(&ok); err != nil {
		return "cancel failed: " + err.Error()
	}
	if !ok {
		return fmt.Sprintf("pg_cancel_backend(%d) returned false", id)
	}
	return fmt.Sprintf("pg_cancel_backend(%d)", id)
}

func (ss *session) sqlConn(ctx context.Context, db string) (*sqlConn, error) {
	if c := ss.conns[db]; c != nil {
		return c, nil
	}
	p, err := ss.ds.pool(ctx, db)
	if err != nil {
		return nil, err
	}
	c, err := p.Conn(ctx)
	if err != nil {
		return nil, err
	}
	sc := &sqlConn{Conn: c, mode: "auto"}
	switch ss.ds.Engine {
	case "mysql":
		var cur sql.NullString
		if err := c.QueryRowContext(ctx, "SELECT CONNECTION_ID(), DATABASE()").Scan(&sc.id, &cur); err != nil {
			c.Close()
			return nil, err
		}
		sc.schema = cur.String
	case "postgres":
		err = c.Raw(func(dc any) error {
			pc := dc.(*stdlib.Conn).Conn()
			sc.id = int64(pc.PgConn().PID())
			return pc.QueryRow(ctx, "SELECT coalesce(current_schema(), '')").Scan(&sc.schema)
		})
		if err != nil {
			c.Close()
			return nil, err
		}
	case "sqlserver":
		// SCHEMA_NAME() is the login's real default schema; unqualified names resolve there,
		// not necessarily to dbo. The schema in the UI only qualifies generated names.
		if err := c.QueryRowContext(ctx, "SELECT @@SPID, DB_NAME(), COALESCE(SCHEMA_NAME(), 'dbo')").Scan(&sc.id, &sc.schema, &sc.sub); err != nil {
			c.Close()
			return nil, err
		}
	case "oracle":
		if err := c.QueryRowContext(ctx, "SELECT SYS_CONTEXT('USERENV', 'SID'), SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL").Scan(&sc.id, &sc.schema); err != nil {
			c.Close()
			return nil, err
		}
	}
	ss.ds.ensureVersion(ctx)
	ss.conns[db] = sc
	return sc, nil
}

func (ss *session) dropConn(db string) {
	if c := ss.conns[db]; c != nil {
		c.Close()
		delete(ss.conns, db)
	}
}

func dbKey(engine string, ns []string) string {
	if engine == "postgres" && len(ns) > 0 {
		return ns[0]
	}
	return ""
}

// applyNS picks the connection for the namespace and switches database / schema on it.
func (ss *session) applyNS(ctx context.Context, ns []string) (*sqlConn, error) {
	d := ss.ds
	key := dbKey(d.Engine, ns)
	c, err := ss.sqlConn(ctx, key)
	if err != nil {
		return nil, err
	}
	ss.db = key
	ss.setCur(key, c)
	switch d.Engine {
	case "mysql":
		if len(ns) > 0 && ns[0] != "" && ns[0] != c.schema {
			if _, err := c.ExecContext(ctx, "USE "+quoteIdent(d.Engine, ns[0])); err != nil {
				return nil, err
			}
			c.schema = ns[0]
		}
	case "postgres":
		if len(ns) > 1 && ns[1] != "" && ns[1] != c.schema {
			if _, err := c.ExecContext(ctx, "SET search_path TO "+quoteIdent(d.Engine, ns[1])); err != nil {
				return nil, err
			}
			c.schema = ns[1]
		}
	case "sqlserver":
		if len(ns) > 0 && ns[0] != "" && ns[0] != c.schema {
			if _, err := c.ExecContext(ctx, "USE "+quoteIdent(d.Engine, ns[0])); err != nil {
				return nil, err
			}
			c.schema = ns[0]
		}
		if len(ns) > 1 && ns[1] != "" {
			c.sub = ns[1] // SQL Server has no session schema; it only qualifies names in the UI
		}
	case "oracle":
		if len(ns) > 0 && ns[0] != "" && ns[0] != c.schema {
			if _, err := c.ExecContext(ctx, "ALTER SESSION SET CURRENT_SCHEMA = "+quoteIdent(d.Engine, ns[0])); err != nil {
				return nil, err
			}
			c.schema = ns[0]
		}
	}
	return c, nil
}

func (ss *session) currentNS(ctx context.Context, c *sqlConn) []string {
	switch ss.ds.Engine {
	case "mysql":
		var db sql.NullString
		c.QueryRowContext(ctx, "SELECT DATABASE()").Scan(&db)
		c.schema = db.String
		return []string{db.String}
	case "postgres":
		var db, schema sql.NullString
		c.QueryRowContext(ctx, "SELECT current_database(), current_schema()").Scan(&db, &schema)
		if schema.Valid {
			c.schema = schema.String
		}
		return []string{db.String, c.schema}
	case "sqlserver":
		var db, schema string
		c.QueryRowContext(ctx, "SELECT DB_NAME(), COALESCE(SCHEMA_NAME(), 'dbo')").Scan(&db, &schema)
		if db != c.schema {
			c.schema, c.sub = db, schema
		}
		return []string{db, c.sub}
	case "oracle":
		c.QueryRowContext(ctx, "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL").Scan(&c.schema)
		return []string{c.schema}
	case "elasticsearch":
		name, _ := ss.ds.esClusterName(ctx)
		return []string{name}
	}
	return []string{"main"}
}

func (ss *session) applyTx(ctx context.Context, c *sqlConn, mode string) error {
	if mode != "manual" {
		mode = "auto"
	}
	if c.mode == mode || ss.ds.Engine == "elasticsearch" {
		return nil
	}
	// Changing the mode must not end an open transaction implicitly (e.g. MySQL SET autocommit = 1).
	if c.inTx {
		return errors.New("transaction open: commit or rollback before changing Tx mode")
	}
	switch {
	case ss.ds.Engine == "mysql":
		v := map[string]string{"auto": "1", "manual": "0"}[mode]
		if _, err := c.ExecContext(ctx, "SET autocommit = "+v); err != nil {
			return err
		}
		c.inTx = false
	case ss.ds.Engine == "sqlserver":
		q := "SET IMPLICIT_TRANSACTIONS ON"
		if mode == "auto" {
			q = "IF @@TRANCOUNT > 0 COMMIT; SET IMPLICIT_TRANSACTIONS OFF"
		}
		if _, err := c.ExecContext(ctx, q); err != nil {
			return err
		}
		c.inTx = false
	case ss.ds.Engine == "oracle":
		// go-ora autocommits outside a driver transaction; Manual keeps one open for the session.
		var err error
		if mode == "manual" {
			err = c.beginTx(ctx, "oracle")
		} else {
			err = c.endTx(ctx, "oracle", true)
		}
		if err != nil {
			return err
		}
		c.inTx = false
	case mode == "auto" && c.inTx:
		if _, err := c.ExecContext(ctx, "COMMIT"); err != nil {
			return err
		}
		c.inTx = false
	}
	c.mode = mode
	return nil
}

// implicitTx: in Tx: Manual the engine opens transactions by itself, no BEGIN needed.
func implicitTx(engine string) bool {
	return engine == "mysql" || engine == "sqlserver" || engine == "oracle" || engine == "elasticsearch"
}

// beginTx / endTx wrap one unit of work (Submit in Tx: Auto, Run Script in a single transaction).
func (c *sqlConn) beginTx(ctx context.Context, engine string) error {
	var q string
	switch engine {
	case "oracle":
		return c.Raw(func(dc any) error {
			tx, err := dc.(driver.ConnBeginTx).BeginTx(ctx, driver.TxOptions{})
			c.otx = tx
			return err
		})
	case "mysql":
		q = "START TRANSACTION"
	case "sqlserver":
		q = "BEGIN TRANSACTION"
	default:
		q = "BEGIN"
	}
	_, err := c.ExecContext(ctx, q)
	return err
}

func (c *sqlConn) endTx(ctx context.Context, engine string, commit bool) error {
	if engine == "oracle" {
		tx := c.otx
		c.otx = nil
		if tx == nil {
			return nil
		}
		if commit {
			return tx.Commit()
		}
		return tx.Rollback()
	}
	q := "ROLLBACK"
	if commit {
		q = "COMMIT"
	}
	_, err := c.ExecContext(ctx, q)
	return err
}

var txControl = map[string]bool{"BEGIN": true, "START": true, "COMMIT": true, "ROLLBACK": true, "END": true, "SAVEPOINT": true, "RELEASE": true}

// beforeStmt opens the implicit transaction of Tx: Manual for engines without autocommit=0.
func (ss *session) beforeStmt(ctx context.Context, c *sqlConn, word string) error {
	if c.mode != "manual" || c.inTx || implicitTx(ss.ds.Engine) || txControl[word] {
		return nil
	}
	if _, err := c.ExecContext(ctx, "BEGIN"); err != nil {
		return err
	}
	c.inTx = true
	return nil
}

func afterStmt(c *sqlConn, word, engine string) {
	switch {
	case word == "COMMIT" || word == "ROLLBACK" || word == "END":
		c.inTx = false
	case (word == "BEGIN" && engine != "oracle") || word == "START":
		c.inTx = true
	case engine == "elasticsearch":
	default:
		if c.mode == "manual" {
			c.inTx = true
		}
	}
}

func (s *server) handleTx(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Session, DS, Action string
		NS                  []string
	}
	if !readJSON(w, r, &req) {
		return
	}
	ss, _, err := s.session(req.Session, req.DS)
	if err != nil {
		writeErr(w, err)
		return
	}
	open := false
	err = ss.run(r, func(ctx context.Context) error {
		c := ss.conns[dbKey(ss.ds.Engine, req.NS)]
		if c == nil {
			return nil
		}
		stmt := map[string]string{"commit": "COMMIT", "rollback": "ROLLBACK"}[req.Action]
		if stmt == "" {
			return errors.New("unknown action")
		}
		if _, err := c.ExecContext(ctx, stmt); err != nil {
			return err
		}
		c.inTx = false
		open = c.inTx
		return nil
	})
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]any{"txOpen": open})
}
