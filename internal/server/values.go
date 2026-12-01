package server

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

func orDefault(s, d string) string {
	if strings.TrimSpace(s) == "" {
		return d
	}
	return s
}

// nsAt is ns[i] without panicking: malformed requests may omit namespace parts.
func nsAt(ns []string, i int) string {
	if i < len(ns) {
		return ns[i]
	}
	return ""
}

const maxCell = 64 << 10

const maxSafe = 1<<53 - 1

// binCell / strCell encode values for the grid. Large values are truncated and loaded on demand.
func binCell(b []byte) any {
	m := map[string]any{"$bin": base64.StdEncoding.EncodeToString(b[:min(len(b), maxCell)]), "size": len(b)}
	if len(b) > maxCell {
		m["$trunc"] = true
	}
	return m
}

func strCell(s string) any {
	if len(s) <= maxCell {
		return s
	}
	cut := maxCell
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return map[string]any{"$str": s[:cut], "size": len(s), "$trunc": true}
}

func intCell(v int64) any {
	if v > maxSafe || v < -maxSafe {
		return strconv.FormatInt(v, 10)
	}
	return v
}

func floatCell(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return strconv.FormatFloat(f, 'g', -1, 64)
	}
	return f
}

// printable reports whether bytes are valid UTF-8 text without control characters.
func printable(b []byte) bool {
	if !utf8.Valid(b) {
		return false
	}
	for _, r := range string(b) {
		if r < 0x20 && r != '\n' && r != '\r' && r != '\t' {
			return false
		}
	}
	return true
}

// cellValue decodes a JSON value coming back from the grid into a driver argument.
func cellValue(v any) any {
	if m, ok := v.(map[string]any); ok {
		if b, ok := m["$bin"].(string); ok {
			raw, _ := base64.StdEncoding.DecodeString(b)
			return raw
		}
		if s, ok := m["$str"].(string); ok {
			return s
		}
	}
	if f, ok := v.(float64); ok && f == math.Trunc(f) && math.Abs(f) <= maxSafe {
		return int64(f)
	}
	return v
}

func isDefault(v any) bool {
	m, ok := v.(map[string]any)
	return ok && m["$default"] == true
}

func quoteIdent(engine, s string) string {
	switch engine {
	case "mysql":
		return "`" + strings.ReplaceAll(s, "`", "``") + "`"
	case "sqlserver":
		return "[" + strings.ReplaceAll(s, "]", "]]") + "]"
	}
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

// fullName is qualified plus the SQL Server database, for queries on pooled connections whose database is unknown.
func fullName(engine string, ns []string, object string) string {
	if engine == "sqlserver" && len(ns) > 0 && ns[0] != "" {
		return quoteIdent(engine, ns[0]) + "." + qualified(engine, ns, object)
	}
	return qualified(engine, ns, object)
}

// placeholder is the n-th (1-based) bind parameter of the engine.
func placeholder(engine string, n int) string {
	switch engine {
	case "postgres":
		return "$" + strconv.Itoa(n)
	case "sqlserver":
		return "@p" + strconv.Itoa(n)
	case "oracle":
		return ":" + strconv.Itoa(n)
	}
	return "?"
}

// insertRows builds one multi-row INSERT with placeholders; into is "table (columns)".
// NULLs are written as literals: SQL Server types nil parameters as nvarchar, which binary / GUID columns reject.
// Oracle before 23ai has no multi-row VALUES, so it gets INSERT ALL.
func insertRows(engine, into string, rows [][]any) (string, []any) {
	var b strings.Builder
	var args []any
	if engine == "oracle" {
		b.WriteString("INSERT ALL")
	} else {
		b.WriteString("INSERT INTO " + into + " VALUES ")
	}
	for i, r := range rows {
		ph := make([]string, len(r))
		for j, v := range r {
			if v == nil {
				ph[j] = "NULL"
				continue
			}
			args = append(args, v)
			ph[j] = placeholder(engine, len(args))
		}
		switch {
		case engine == "oracle":
			b.WriteString("\n  INTO " + into + " VALUES (" + strings.Join(ph, ", ") + ")")
		case i > 0:
			b.WriteString(", (" + strings.Join(ph, ", ") + ")")
		default:
			b.WriteString("(" + strings.Join(ph, ", ") + ")")
		}
	}
	if engine == "oracle" {
		b.WriteString("\nSELECT 1 FROM DUAL")
	}
	return b.String(), args
}

func qualified(engine string, ns []string, object string) string {
	q := quoteIdent(engine, object)
	switch engine {
	case "mysql":
		if len(ns) > 0 && ns[0] != "" {
			return quoteIdent(engine, ns[0]) + "." + q
		}
	case "postgres":
		if len(ns) > 1 && ns[1] != "" {
			return quoteIdent(engine, ns[1]) + "." + q
		}
	case "sqlite":
		if len(ns) > 0 && ns[0] != "" && ns[0] != "main" {
			return quoteIdent(engine, ns[0]) + "." + q
		}
	case "sqlserver":
		if len(ns) > 1 && ns[1] != "" {
			return quoteIdent(engine, ns[1]) + "." + q
		}
	case "oracle":
		if len(ns) > 0 && ns[0] != "" {
			return quoteIdent(engine, ns[0]) + "." + q
		}
	}
	return q
}

func sqlLiteral(engine string, v any) string {
	switch x := v.(type) {
	case nil:
		return "NULL"
	case bool:
		if engine == "postgres" {
			return strconv.FormatBool(x)
		}
		if x {
			return "1"
		}
		return "0"
	case numStr:
		return string(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	case float64:
		return strconv.FormatFloat(x, 'g', -1, 64)
	case []byte:
		switch engine {
		case "mysql":
			return "0x" + hex.EncodeToString(x)
		case "postgres":
			return `'\x` + hex.EncodeToString(x) + "'::bytea"
		case "sqlserver":
			return "0x" + hex.EncodeToString(x)
		case "oracle":
			return "HEXTORAW('" + hex.EncodeToString(x) + "')"
		}
		return "X'" + hex.EncodeToString(x) + "'"
	case string:
		s := strings.ReplaceAll(x, "'", "''")
		if engine == "mysql" {
			s = strings.ReplaceAll(s, `\`, `\\`)
		}
		if engine == "sqlserver" {
			return "N'" + s + "'"
		}
		return "'" + s + "'"
	default:
		return sqlLiteral(engine, fmt.Sprint(x))
	}
}

func sortedKeys(m map[string]any, order []string) []string {
	pos := map[string]int{}
	for i, n := range order {
		pos[n] = i
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		pi, iok := pos[keys[i]]
		pj, jok := pos[keys[j]]
		if iok && jok {
			return pi < pj
		}
		return keys[i] < keys[j]
	})
	return keys
}
