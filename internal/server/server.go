// Package server implements the dbjack HTTP API and serves the embedded frontend.
package server

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"strings"
	"sync"
)

type server struct {
	list     []*dataSource
	byID     map[string]*dataSource
	mu       sync.Mutex
	sessions map[string]*session

	shells       []shell
	defaultShell string
}

// New returns the console handler, to be mounted at base (already normalized).
func New(base string, sources []Source, assets fs.FS) (http.Handler, error) {
	list, err := Resolve(sources)
	if err != nil {
		return nil, err
	}
	srv := &server{list: list, byID: map[string]*dataSource{}, sessions: map[string]*session{}}
	for _, d := range list {
		srv.byID[d.ID] = d
	}
	srv.shells, srv.defaultShell = detectShells()
	index, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		return nil, fmt.Errorf("frontend not built (run: pnpm -C web build): %w", err)
	}
	index = []byte(strings.Replace(string(index), `<base href="/" />`, `<base href="`+base+`/" />`, 1))
	files := http.FileServerFS(assets)
	go srv.reap()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/datasources", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, srv.list) })
	mux.HandleFunc("POST /api/datasources/{id}/test", srv.handleTest)
	mux.HandleFunc("POST /api/sessions/ping", srv.handlePing)
	mux.HandleFunc("POST /api/sessions/close", srv.handleClose)
	mux.HandleFunc("POST /api/cancel", srv.handleCancel)
	mux.HandleFunc("POST /api/exec", srv.handleExec)
	mux.HandleFunc("POST /api/fetch", srv.handleFetch)
	mux.HandleFunc("POST /api/tx", srv.handleTx)
	mux.HandleFunc("POST /api/meta/children", srv.handleChildren)
	mux.HandleFunc("POST /api/meta/names", srv.handleNames)
	mux.HandleFunc("POST /api/meta/ddl", srv.handleDDL)
	mux.HandleFunc("POST /api/meta/table", srv.handleTableInfo)
	mux.HandleFunc("POST /api/meta/columns", srv.handleColumns)
	mux.HandleFunc("POST /api/data/query", srv.handleDataQuery)
	mux.HandleFunc("POST /api/data/count", srv.handleDataCount)
	mux.HandleFunc("POST /api/data/submit", srv.handleDataSubmit)
	mux.HandleFunc("POST /api/data/cell", srv.handleDataCell)
	mux.HandleFunc("POST /api/redis/scan", srv.handleRedisScan)
	mux.HandleFunc("POST /api/redis/key", srv.handleRedisKey)
	mux.HandleFunc("POST /api/redis/submit", srv.handleRedisSubmit)
	mux.HandleFunc("POST /api/kafka/consume", srv.handleKafkaConsume)
	mux.HandleFunc("POST /api/kafka/produce", srv.handleKafkaProduce)
	mux.HandleFunc("POST /api/kafka/topic", srv.handleKafkaTopic)
	mux.HandleFunc("POST /api/kafka/group", srv.handleKafkaGroup)
	mux.HandleFunc("POST /api/export", srv.handleExport)
	mux.HandleFunc("POST /api/import", srv.handleImport)
	mux.HandleFunc("POST /api/runscript", srv.handleRunScript)
	mux.HandleFunc("POST /api/copy", srv.handleCopy)
	mux.HandleFunc("GET /api/terminal/shells", srv.handleShells)
	mux.HandleFunc("GET /api/terminal", srv.handleTerminal)
	mux.HandleFunc("/api/", http.NotFound)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(r.URL.Path, "/")
		if p != "" && p != "index.html" {
			if f, err := assets.Open(p); err == nil {
				f.Close()
				files.ServeHTTP(w, r)
				return
			}
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Write(index)
	})
	if base == "" {
		return mux, nil
	}
	return http.StripPrefix(base, mux), nil
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		writeErr(w, fmt.Errorf("bad request: %w", err))
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusBadRequest)
	json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
}
