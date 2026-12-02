package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// session is the implicit per-tab connection state. Operations inside a session are serialized.
type session struct {
	id string
	ds *dataSource

	mu   sync.Mutex // held for the duration of an operation
	last time.Time  // guarded by server.mu

	// SQL: one connection per database (PostgreSQL switches databases by switching connections).
	conns  map[string]*sqlConn
	db     string // current database key
	txMode string
	plan   bool // SQL Server: SHOWPLAN / STATISTICS XML is on
	// MongoDB
	mdb string
	// Redis: rconn/rdb are guarded by cmu, since cancel may close the connection mid-operation.
	rconn *redis.Conn
	rdb   int

	cmu      sync.Mutex    // guards cancel state, rconn and rdb
	cancel   func() string // cancels the running operation, returns a message
	canceled bool          // set when Stop is requested for the operation holding ss.mu
	cur      *sqlConn      // connection used by the running operation
	curDB    string
}

type sqlConn struct {
	*sql.Conn
	id     int64 // MySQL connection id / PostgreSQL backend pid
	schema string
	sub    string // SQL Server: schema picked in the UI
	inTx   bool
	mode   string    // MySQL: autocommit state applied
	otx    driver.Tx // Oracle: open driver transaction (autocommit off)
}

func (s *server) session(id, dsID string) (*session, *dataSource, error) {
	d := s.byID[dsID]
	if d == nil {
		return nil, nil, fmt.Errorf("unknown data source %q", dsID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" {
		// One-off operation (dialogs): a private session closed by the caller.
		return &session{id: "", ds: d, conns: map[string]*sqlConn{}, last: time.Now()}, d, nil
	}
	ss := s.sessions[id]
	if ss == nil || ss.ds != d {
		ss = &session{id: id, ds: d, conns: map[string]*sqlConn{}}
		s.sessions[id] = ss
	}
	ss.last = time.Now()
	return ss, d, nil
}

func (ss *session) close() {
	for _, c := range ss.conns {
		c.Raw(func(any) error { return driver.ErrBadConn })
	}
	ss.conns = map[string]*sqlConn{}
	if c, _ := ss.redisState(); c != nil {
		c.Close()
		ss.setRConn(nil)
	}
}

// run executes fn with the session lock held. If the request goes away (page closed or Stop),
// the engine-specific cancel is triggered.
func (ss *session) run(r *http.Request, fn func(ctx context.Context) error) error {
	ss.mu.Lock()
	defer ss.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-r.Context().Done():
			msg := ss.cancelNow()
			slog.Info("request gone, cancelled", "session", ss.id, "result", msg)
		case <-done:
		}
	}()
	ss.setCancel(ctx, cancel)
	defer ss.clearCancel()
	return fn(ctx)
}

func (ss *session) setCancel(ctx context.Context, cancel context.CancelFunc) {
	ss.cmu.Lock()
	defer ss.cmu.Unlock()
	ss.canceled = false
	d := ss.ds
	switch d.Engine {
	case "mysql", "postgres":
		ss.cancel = func() string {
			ss.cmu.Lock()
			conn, db := ss.cur, ss.curDB
			ss.cmu.Unlock()
			if conn == nil {
				cancel()
				return "cancelled"
			}
			return d.sqlCancel(db, conn.id)
		}
	case "redis":
		ss.cancel = func() string {
			cancel()
			if c, _ := ss.redisState(); c != nil {
				c.Close()
			}
			return "connection closed (session state lost)"
		}
	case "mongodb":
		ss.cancel = func() string {
			msg := d.mongoKill(ss.id)
			cancel()
			return msg
		}
	default:
		ss.cancel = func() string { cancel(); return "interrupted" }
	}
}

func (ss *session) clearCancel() {
	ss.cmu.Lock()
	ss.cancel, ss.cur = nil, nil
	ss.cmu.Unlock()
}

func (ss *session) setCur(db string, c *sqlConn) {
	ss.cmu.Lock()
	ss.cur, ss.curDB = c, db
	ss.cmu.Unlock()
}

// redisState / setRConn / setRDB guard the connection pointer and db index with cmu:
// cancel and close run outside the operation's session lock.
func (ss *session) redisState() (*redis.Conn, int) {
	ss.cmu.Lock()
	defer ss.cmu.Unlock()
	return ss.rconn, ss.rdb
}

func (ss *session) setRConn(c *redis.Conn) {
	ss.cmu.Lock()
	ss.rconn = c
	ss.cmu.Unlock()
}

func (ss *session) setRDB(db int) {
	ss.cmu.Lock()
	ss.rdb = db
	ss.cmu.Unlock()
}

func (ss *session) cancelNow() string {
	ss.cmu.Lock()
	c := ss.cancel
	if c != nil {
		ss.canceled = true
	}
	ss.cmu.Unlock()
	if c == nil {
		return "nothing to cancel"
	}
	return c()
}

func (ss *session) wasCanceled() bool {
	ss.cmu.Lock()
	defer ss.cmu.Unlock()
	return ss.canceled
}

func (s *server) reap() {
	for range time.Tick(30 * time.Second) {
		s.mu.Lock()
		var dead []*session
		for id, ss := range s.sessions {
			if time.Since(ss.last) > 5*time.Minute {
				dead = append(dead, ss)
				delete(s.sessions, id)
			}
		}
		s.mu.Unlock()
		for _, ss := range dead {
			go func() {
				ss.mu.Lock()
				defer ss.mu.Unlock()
				ss.close()
			}()
		}
	}
}

func (s *server) handlePing(w http.ResponseWriter, r *http.Request) {
	var req struct{ IDs []string }
	if !readJSON(w, r, &req) {
		return
	}
	s.mu.Lock()
	for _, id := range req.IDs {
		if ss := s.sessions[id]; ss != nil {
			ss.last = time.Now()
		}
	}
	s.mu.Unlock()
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *server) handleClose(w http.ResponseWriter, r *http.Request) {
	var req struct{ ID string }
	if !readJSON(w, r, &req) {
		return
	}
	s.mu.Lock()
	ss := s.sessions[req.ID]
	delete(s.sessions, req.ID)
	s.mu.Unlock()
	if ss != nil {
		go func() {
			ss.cancelNow()
			ss.mu.Lock()
			defer ss.mu.Unlock()
			ss.close()
		}()
	}
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *server) handleCancel(w http.ResponseWriter, r *http.Request) {
	var req struct{ Session string }
	if !readJSON(w, r, &req) {
		return
	}
	s.mu.Lock()
	ss := s.sessions[req.Session]
	s.mu.Unlock()
	if ss == nil {
		writeJSON(w, map[string]string{"message": "nothing to cancel"})
		return
	}
	writeJSON(w, map[string]string{"message": ss.cancelNow()})
}
