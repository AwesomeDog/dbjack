package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/stdlib"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

type importSpec struct {
	DS        string   `json:"ds"`
	NS        []string `json:"ns"`
	Table     string   `json:"table"`
	CreateDDL string   `json:"createDDL"`
	Format    string   `json:"format"` // csv | json | ndjson
	Delimiter string   `json:"delimiter"`
	Header    bool     `json:"header"`
	EmptyNull bool     `json:"emptyNull"`
	Mapping   []struct {
		Source string `json:"source"` // CSV column index or JSON key
		Target string `json:"target"`
	} `json:"mapping"`
	Batch    int  `json:"batch"`
	SingleTx bool `json:"singleTx"`
}

// records streams source records as name → value maps (CSV keys are column indexes).
func records(r io.Reader, spec importSpec, fn func(rec map[string]any) error) error {
	switch spec.Format {
	case "csv":
		cr := csv.NewReader(bufio.NewReaderSize(r, 1<<20))
		cr.Comma, _ = utf8.DecodeRuneInString(orDefault(spec.Delimiter, ","))
		cr.FieldsPerRecord = -1
		cr.LazyQuotes = true
		first := true
		for {
			rec, err := cr.Read()
			if errors.Is(err, io.EOF) {
				return nil
			}
			if err != nil {
				return err
			}
			if first {
				first = false
				if len(rec) > 0 {
					rec[0] = strings.TrimPrefix(rec[0], "\uFEFF")
				}
				if spec.Header {
					continue
				}
			}
			m := make(map[string]any, len(rec))
			for i, v := range rec {
				if v == "" && spec.EmptyNull {
					m[strconv.Itoa(i)] = nil
				} else {
					m[strconv.Itoa(i)] = v
				}
			}
			if err := fn(m); err != nil {
				return err
			}
		}
	case "json", "ndjson":
		dec := json.NewDecoder(bufio.NewReaderSize(r, 1<<20))
		if spec.Format == "json" {
			if t, err := dec.Token(); err != nil || t != json.Delim('[') {
				return errors.New("JSON import expects an array of objects")
			}
		}
		for dec.More() {
			var raw json.RawMessage
			if err := dec.Decode(&raw); err != nil {
				return err
			}
			var m map[string]any
			dec2 := json.NewDecoder(bytes.NewReader(raw))
			dec2.UseNumber()
			if err := dec2.Decode(&m); err != nil {
				return err
			}
			m["$raw"] = raw
			if err := fn(m); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("unsupported format %q", spec.Format)
}

func importValue(v any) any {
	switch x := v.(type) {
	case map[string]any, []any:
		b, _ := json.Marshal(x)
		return string(b)
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		return string(x)
	}
	return v
}

// bsonNumber maps a JSON number token without silent precision loss: integers
// become int64, and a double is used only when its shortest round-trip decimal
// equals the source token.
func bsonNumber(n json.Number) (any, error) {
	if i, err := n.Int64(); err == nil {
		return i, nil
	}
	f, err := n.Float64()
	if err != nil {
		return nil, fmt.Errorf("number %s is out of range: %w", n, err)
	}
	src, ok := new(big.Rat).SetString(string(n))
	short, okShort := new(big.Rat).SetString(strconv.FormatFloat(f, 'g', -1, 64))
	if !ok || !okShort || src.Cmp(short) != 0 {
		return nil, fmt.Errorf("number %s cannot be stored losslessly", n)
	}
	return f, nil
}

func (s *server) handleImport(w http.ResponseWriter, r *http.Request) {
	var spec importSpec
	if err := json.Unmarshal([]byte(r.URL.Query().Get("spec")), &spec); err != nil {
		writeErr(w, err)
		return
	}
	d := s.byID[spec.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	if spec.Batch <= 0 {
		spec.Batch = 500
	}
	ctx := r.Context()
	start := time.Now()
	n, outcome, err := d.importData(ctx, r.Body, spec)
	res := map[string]any{"rows": n, "ms": time.Since(start).Milliseconds()}
	if outcome != "" {
		res["txOutcome"] = outcome
	}
	if err != nil {
		res["error"] = err.Error()
	}
	writeJSON(w, res)
}

func (d *dataSource) importData(ctx context.Context, body io.Reader, spec importSpec) (int64, string, error) {
	var n int64
	if d.Engine == "mongodb" {
		if spec.SingleTx {
			return 0, "", errors.New("single transaction is not supported for MongoDB")
		}
		c, err := d.mongoClient()
		if err != nil {
			return 0, "", err
		}
		coll := c.Database(nsAt(spec.NS, 0)).Collection(spec.Table)
		var batch []any
		flush := func() error {
			if len(batch) == 0 {
				return nil
			}
			start := n
			res, err := coll.InsertMany(ctx, batch)
			if res != nil {
				n += int64(len(res.InsertedIDs))
			}
			if err != nil {
				var bwe mongo.BulkWriteException
				if errors.As(err, &bwe) && len(bwe.WriteErrors) > 0 {
					return fmt.Errorf("source row %d: %w", start+int64(bwe.WriteErrors[0].Index)+1, err)
				}
				return err
			}
			batch = batch[:0]
			return nil
		}
		err = records(body, spec, func(rec map[string]any) error {
			var doc bson.D
			if raw, ok := rec["$raw"].(json.RawMessage); ok && len(spec.Mapping) == 0 {
				if err := bson.UnmarshalExtJSON(raw, false, &doc); err != nil {
					return err
				}
			} else {
				for _, m := range spec.Mapping {
					if m.Target == "" {
						continue
					}
					v := rec[m.Source]
					if s, ok := v.(string); ok && spec.Format == "csv" {
						v = inferValue(s)
					} else if num, ok := v.(json.Number); ok {
						converted, e := bsonNumber(num)
						if e != nil {
							return fmt.Errorf("field %q: %w", m.Source, e)
						}
						v = converted
					}
					doc = setPath(doc, strings.Split(m.Target, "."), v)
				}
			}
			batch = append(batch, doc)
			if len(batch) >= spec.Batch {
				return flush()
			}
			return nil
		})
		if err == nil {
			err = flush()
		}
		return n, "", err
	}
	p, err := d.pool(ctx, dbKey(d.Engine, spec.NS))
	if err != nil {
		return 0, "", err
	}
	conn, err := p.Conn(ctx)
	if err != nil {
		return 0, "", err
	}
	defer conn.Close()
	var targets, sources []string
	for _, m := range spec.Mapping {
		if m.Target != "" {
			targets = append(targets, m.Target)
			sources = append(sources, m.Source)
		}
	}
	if len(targets) == 0 {
		return 0, "", errors.New("no columns mapped")
	}
	q := qualified(d.Engine, spec.NS, spec.Table)
	qcols := make([]string, len(targets))
	for i, t := range targets {
		qcols[i] = quoteIdent(d.Engine, t)
	}
	if (d.Engine == "mysql" || d.Engine == "sqlserver") && len(spec.NS) > 0 {
		if _, err := conn.ExecContext(ctx, "USE "+quoteIdent(d.Engine, nsAt(spec.NS, 0))); err != nil {
			return 0, "", err
		}
	}
	sc := &sqlConn{Conn: conn, mode: "auto"}
	if spec.SingleTx {
		if err := sc.beginTx(ctx, d.Engine); err != nil {
			return 0, "", err
		}
	}
	finish := func(rows int64, err error) (int64, string, error) {
		if !spec.SingleTx {
			return rows, "", err
		}
		if err != nil {
			if e := sc.endTx(context.Background(), d.Engine, false); e != nil {
				return 0, "unknown", err
			}
			return 0, "rolledback", err
		}
		if e := sc.endTx(ctx, d.Engine, true); e != nil {
			return 0, "unknown", e
		}
		return rows, "committed", nil
	}
	if strings.TrimSpace(spec.CreateDDL) != "" {
		for _, st := range splitAll(spec.CreateDDL, d.Engine) {
			if _, err := conn.ExecContext(ctx, st.Text); err != nil {
				return finish(0, fmt.Errorf("create table: %w", err))
			}
		}
	}
	if d.Engine == "postgres" {
		// COPY FROM STDIN in CSV: the server converts types. NULL = unquoted empty field.
		pr, pw := io.Pipe()
		var written atomic.Int64
		go func() {
			bw := bufio.NewWriterSize(pw, 1<<20)
			err := records(body, spec, func(rec map[string]any) error {
				for i, src := range sources {
					if i > 0 {
						bw.WriteByte(',')
					}
					if v := importValue(rec[src]); v != nil {
						bw.WriteString("\"" + strings.ReplaceAll(fmt.Sprint(v), "\"", "\"\"") + "\"")
					}
				}
				bw.WriteByte('\n')
				written.Add(1)
				return nil
			})
			if err == nil {
				err = bw.Flush()
			}
			pw.CloseWithError(err)
		}()
		err := conn.Raw(func(dc any) error {
			_, err := dc.(*stdlib.Conn).Conn().PgConn().CopyFrom(ctx, pr, "COPY "+q+" ("+strings.Join(qcols, ", ")+") FROM STDIN WITH (FORMAT csv)")
			return err
		})
		pr.Close()
		if err == nil {
			n = written.Load()
		}
		return finish(n, err)
	}
	per := min(spec.Batch, max(1, maxParams(d.Engine)/len(targets)))
	var rows [][]any
	flush := func() error {
		if len(rows) == 0 {
			return nil
		}
		first := n + 1
		text, args := insertRows(d.Engine, q+" ("+strings.Join(qcols, ", ")+")", rows)
		if _, err := conn.ExecContext(ctx, text, args...); err != nil {
			return fmt.Errorf("source rows starting at %d: %w", first, err)
		}
		n += int64(len(rows))
		rows = rows[:0]
		return nil
	}
	err = records(body, spec, func(rec map[string]any) error {
		row := make([]any, len(sources))
		for i, src := range sources {
			row[i] = importValue(rec[src])
		}
		rows = append(rows, row)
		if len(rows) >= per {
			return flush()
		}
		return nil
	})
	if err == nil {
		err = flush()
	}
	return finish(n, err)
}

// maxParams bounds the bind parameters of one batched INSERT (SQL Server: 2100 and 1000 rows).
func maxParams(engine string) int {
	if engine == "sqlserver" {
		return 2000
	}
	return 60000
}

var intRe = regexp.MustCompile(`^-?\d{1,18}$`)

var floatRe = regexp.MustCompile(`^-?\d+\.\d+([eE][-+]?\d+)?$`)

func inferValue(s string) any {
	switch {
	case intRe.MatchString(s):
		n, _ := strconv.ParseInt(s, 10, 64)
		return n
	case floatRe.MatchString(s):
		f, _ := strconv.ParseFloat(s, 64)
		return f
	case s == "true":
		return true
	case s == "false":
		return false
	}
	return s
}
