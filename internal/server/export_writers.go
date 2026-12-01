package server

import (
	"encoding/base64"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
)

type rowWriter interface {
	begin(cols []string) error
	row(vals []any) error
	end() error
}

type csvWriter struct {
	w      *csv.Writer
	header bool
}

func (c *csvWriter) begin(cols []string) error {
	if c.header {
		return c.w.Write(cols)
	}
	return nil
}

func (c *csvWriter) row(vals []any) error {
	rec := make([]string, len(vals))
	for i, v := range vals {
		rec[i] = textVal(v)
	}
	return c.w.Write(rec)
}

func (c *csvWriter) end() error { c.w.Flush(); return c.w.Error() }

func textVal(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case []byte:
		return "0x" + hex.EncodeToString(x)
	case numStr:
		return string(x)
	case json.RawMessage:
		return string(x)
	case float64:
		return strconv.FormatFloat(x, 'g', -1, 64)
	}
	return fmt.Sprint(v)
}

type jsonWriter struct {
	w      io.Writer
	cols   []string
	ndjson bool
	n      int
}

func (j *jsonWriter) begin(cols []string) error {
	j.cols = cols
	if !j.ndjson {
		_, err := io.WriteString(j.w, "[\n")
		return err
	}
	return nil
}

func (j *jsonWriter) row(vals []any) error {
	var b strings.Builder
	b.WriteByte('{')
	for i, v := range vals {
		if i > 0 {
			b.WriteByte(',')
		}
		k, _ := json.Marshal(j.cols[i])
		b.Write(k)
		b.WriteByte(':')
		b.WriteString(jsonVal(v))
	}
	b.WriteByte('}')
	return j.raw(b.String())
}

func (j *jsonWriter) raw(s string) error {
	sep := ""
	if j.ndjson {
		s += "\n"
	} else if j.n > 0 {
		sep = ",\n"
	}
	j.n++
	_, err := io.WriteString(j.w, sep+s)
	return err
}

func (j *jsonWriter) end() error {
	if !j.ndjson {
		_, err := io.WriteString(j.w, "\n]\n")
		return err
	}
	return nil
}

func jsonVal(v any) string {
	switch x := v.(type) {
	case numStr:
		if _, err := strconv.ParseFloat(string(x), 64); err == nil {
			return string(x)
		}
		b, _ := json.Marshal(string(x))
		return string(b)
	case []byte:
		b, _ := json.Marshal(base64.StdEncoding.EncodeToString(x))
		return string(b)
	case json.RawMessage:
		return string(x)
	case float64:
		b, err := json.Marshal(x)
		if err != nil {
			b, _ = json.Marshal(fmt.Sprint(x))
		}
		return string(b)
	}
	b, err := json.Marshal(v)
	if err != nil {
		b, _ = json.Marshal(fmt.Sprint(v))
	}
	return string(b)
}

type sqlWriter struct {
	w      io.Writer
	engine string
	table  string
	batch  int
	cols   []string
	buf    []string
}

func (s *sqlWriter) begin(cols []string) error {
	s.cols = cols
	return nil
}

func (s *sqlWriter) row(vals []any) error {
	lits := make([]string, len(vals))
	for i, v := range vals {
		lits[i] = sqlLiteral(s.engine, v)
	}
	s.buf = append(s.buf, "("+strings.Join(lits, ", ")+")")
	if len(s.buf) >= s.batch || len(s.buf) >= 1000 { // SQL Server: at most 1000 rows per VALUES
		return s.flush()
	}
	return nil
}

func (s *sqlWriter) flush() error {
	if len(s.buf) == 0 {
		return nil
	}
	cols := make([]string, len(s.cols))
	for i, c := range s.cols {
		cols[i] = quoteIdent(s.engine, c)
	}
	into := s.table + " (" + strings.Join(cols, ", ") + ")"
	text := "INSERT INTO " + into + "\nVALUES " + strings.Join(s.buf, ",\n       ") + ";\n"
	if s.engine == "oracle" { // no multi-row VALUES before 23ai
		text = "INSERT ALL\n  INTO " + into + " VALUES " + strings.Join(s.buf, "\n  INTO "+into+" VALUES ") + "\nSELECT 1 FROM DUAL;\n"
	}
	_, err := io.WriteString(s.w, text)
	s.buf = s.buf[:0]
	return err
}

func (s *sqlWriter) end() error { return s.flush() }
