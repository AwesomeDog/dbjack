package server

import (
	"bufio"
	"errors"
	"io"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

func firstWord(s string) string {
	s = stripLeadingComments(s)
	i := strings.IndexFunc(s, func(r rune) bool { return !(r == '_' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') })
	if i < 0 {
		i = len(s)
	}
	return strings.ToUpper(s[:i])
}

func stripLeadingComments(s string) string {
	for {
		s = strings.TrimSpace(s)
		switch {
		case strings.HasPrefix(s, "--"), strings.HasPrefix(s, "#"):
			i := strings.IndexByte(s, '\n')
			if i < 0 {
				return ""
			}
			s = s[i+1:]
		case strings.HasPrefix(s, "/*") && !strings.HasPrefix(s, "/*!"):
			i := strings.Index(s, "*/")
			if i < 0 {
				return ""
			}
			s = s[i+2:]
		default:
			return s
		}
	}
}

// stmt is one statement of a script; Start/End are byte offsets in the source, Line is 1-based.
type stmt struct {
	Text       string
	Line       int
	Start, End int
}

// splitter streams SQL statements from a reader. It understands quotes, comments,
// PostgreSQL dollar quoting, MySQL DELIMITER directives and BEGIN…END bodies of
// MySQL / SQLite routines and triggers.
type splitter struct {
	r      *bufio.Reader
	engine string
	delim  string
	line   int
	off    int
	peeked []rune
}

func newSplitter(r io.Reader, engine string) *splitter {
	return &splitter{r: bufio.NewReaderSize(r, 64<<10), engine: engine, delim: ";", line: 1}
}

func (s *splitter) read() (rune, error) {
	var c rune
	if n := len(s.peeked); n > 0 {
		c = s.peeked[0]
		s.peeked = s.peeked[1:]
	} else {
		var err error
		c, _, err = s.r.ReadRune()
		if err != nil {
			return 0, err
		}
	}
	s.off += utf8.RuneLen(c)
	if c == '\n' {
		s.line++
	}
	return c, nil
}

// peek returns the next n runes without consuming them (fewer at EOF).
func (s *splitter) peek(n int) []rune {
	for len(s.peeked) < n {
		c, _, err := s.r.ReadRune()
		if err != nil {
			break
		}
		s.peeked = append(s.peeked, c)
	}
	if len(s.peeked) < n {
		return s.peeked
	}
	return s.peeked[:n]
}

func (s *splitter) peekIs(str string) bool {
	rs := []rune(str)
	p := s.peek(len(rs))
	if len(p) < len(rs) {
		return false
	}
	for i := range rs {
		if unicode.ToLower(p[i]) != unicode.ToLower(rs[i]) {
			return false
		}
	}
	return true
}

func isIdent(c rune) bool { return c == '_' || c == '$' || unicode.IsLetter(c) || unicode.IsDigit(c) }

func (s *splitter) next() (stmt, error) {
	var b strings.Builder
	st := stmt{Line: -1}
	started := false
	hasCode := false
	mark := func() {
		if !started {
			started = true
			st.Line = s.line
			st.Start = s.off
		}
	}
	var words []string // leading words, to detect compound bodies
	compound := false
	untilTerm := false // SQL Server / Oracle bodies run to the GO / "/" line
	depth := 0
	prevWord := ""
	var word strings.Builder
	var prev rune
	flushWord := func() {
		if word.Len() == 0 {
			return
		}
		w := strings.ToUpper(word.String())
		word.Reset()
		if len(words) < 12 {
			words = append(words, w)
			if !compound && s.engine != "postgres" && isCompound(words, s.engine) {
				compound = true
				untilTerm = s.engine == "sqlserver" || s.engine == "oracle"
			}
		}
		if compound {
			switch w {
			case "BEGIN":
				depth++
			case "CASE":
				if prevWord != "END" {
					depth++
				}
			case "END":
				depth--
			case "IF", "LOOP", "WHILE", "REPEAT":
				if prevWord == "END" {
					depth++ // "END IF" closes a block that never opened a level
				}
			}
		}
		prevWord = w
	}
	finish := func(end int) stmt {
		st.Text = strings.TrimSpace(b.String())
		st.End = end
		return st
	}
	atLineStart := true

	for {
		// SQL Server GO / Oracle "/" on a line of its own ends the statement.
		if atLineStart && s.termLine() {
			flushWord()
			if hasCode {
				return finish(s.off), nil
			}
			b.Reset()
			started = false
			words, compound, untilTerm, depth, prevWord = nil, false, false, 0, ""
			continue
		}
		// MySQL client DELIMITER directive, only between statements.
		if s.engine == "mysql" && atLineStart && !hasCode && s.peekIs("delimiter ") {
			var line strings.Builder
			for {
				c, err := s.read()
				if err != nil || c == '\n' {
					break
				}
				line.WriteRune(c)
			}
			if d := strings.TrimSpace(line.String()[len("delimiter "):]); d != "" {
				s.delim = d
			}
			b.Reset()
			started = false
			continue
		}
		if !untilTerm && s.peekIs(s.delim) {
			flushWord() // a trailing END changes depth
			if !compound || depth <= 0 {
				for range []rune(s.delim) {
					s.read()
				}
				if hasCode {
					return finish(s.off), nil
				}
				b.Reset()
				started, hasCode = false, false
				words, compound, depth, prevWord = nil, false, 0, ""
				continue
			}
		}
		c, err := s.read()
		if errors.Is(err, io.EOF) {
			flushWord()
			if hasCode {
				return finish(s.off), nil
			}
			return stmt{}, io.EOF
		}
		if err != nil {
			return stmt{}, err
		}
		atLineStart = c == '\n'
		switch {
		case c == '-' && s.peekIs("-"), c == '#' && s.engine == "mysql":
			flushWord()
			if started {
				b.WriteRune(c)
			}
			for {
				c2, err := s.read()
				if err != nil {
					break
				}
				if c2 == '\n' {
					atLineStart = true
					if started {
						b.WriteRune(c2)
					}
					break
				}
				if started {
					b.WriteRune(c2)
				}
			}
			continue
		case c == '/' && s.peekIs("*"):
			flushWord()
			mark()
			b.WriteRune(c)
			for {
				c2, err := s.read()
				if err != nil {
					break
				}
				b.WriteRune(c2)
				if c2 == '*' && s.peekIs("/") {
					c3, _ := s.read()
					b.WriteRune(c3)
					break
				}
			}
			hasCode = true
			continue
		case c == '\'' || c == '"' || (c == '`' && s.engine != "postgres") || (c == '[' && s.engine == "sqlserver"):
			flushWord()
			mark()
			hasCode = true
			b.WriteRune(c)
			end := c
			if c == '[' {
				end = ']'
			}
			escapes := c != '`' && (s.engine == "mysql" || (s.engine == "postgres" && c == '\'' && (prev == 'E' || prev == 'e')))
			for {
				c2, err := s.read()
				if err != nil {
					break
				}
				b.WriteRune(c2)
				if escapes && c2 == '\\' {
					if c3, err := s.read(); err == nil {
						b.WriteRune(c3)
					}
					continue
				}
				if c2 == end {
					if p := s.peek(1); len(p) == 1 && p[0] == end { // doubled quote
						c3, _ := s.read()
						b.WriteRune(c3)
						continue
					}
					break
				}
			}
			prev = c
			continue
		case c == '$' && s.engine == "postgres" && !isIdent(prev):
			// Dollar quote: $tag$ … $tag$
			tag := "$"
			p := s.peek(64)
			ok := false
			for i, r := range p {
				if r == '$' {
					tag += string(p[:i]) + "$"
					ok = true
					break
				}
				if !isIdent(r) || unicode.IsDigit(r) && i == 0 {
					break
				}
			}
			if ok {
				flushWord()
				mark()
				hasCode = true
				b.WriteRune(c)
				for range []rune(tag)[1:] {
					c2, _ := s.read()
					b.WriteRune(c2)
				}
				for {
					if s.peekIs(tag) {
						for range []rune(tag) {
							c2, _ := s.read()
							b.WriteRune(c2)
						}
						break
					}
					c2, err := s.read()
					if err != nil {
						break
					}
					b.WriteRune(c2)
				}
				prev = '$'
				continue
			}
		}
		if unicode.IsSpace(c) {
			flushWord()
			if started {
				b.WriteRune(c)
			}
			prev = c
			continue
		}
		mark()
		hasCode = true
		b.WriteRune(c)
		if isIdent(c) {
			word.WriteRune(c)
		} else {
			flushWord()
		}
		prev = c
	}
}

// termLine consumes a line holding only the batch terminator: SQL Server GO, Oracle "/".
func (s *splitter) termLine() bool {
	word := map[string]string{"sqlserver": "go", "oracle": "/"}[s.engine]
	if word == "" {
		return false
	}
	p := s.peek(80)
	i := 0
	for i < len(p) && (p[i] == ' ' || p[i] == '\t') {
		i++
	}
	if i+len(word) > len(p) || strings.ToLower(string(p[i:i+len(word)])) != word {
		return false
	}
	j := i + len(word)
	for j < len(p) && (p[j] == ' ' || p[j] == '\t' || p[j] == '\r') {
		j++
	}
	switch {
	case j < len(p) && p[j] == '\n':
		j++
	case j < len(p) || len(p) == 80:
		return false
	}
	for range j {
		s.read()
	}
	return true
}

func isCompound(words []string, engine string) bool {
	if len(words) >= 3 && words[0] == "BEGIN" && words[1] == "NOT" && words[2] == "ATOMIC" {
		return true
	}
	if engine == "oracle" && (words[0] == "BEGIN" || words[0] == "DECLARE") {
		return true // anonymous PL/SQL block
	}
	if len(words) < 2 || !(words[0] == "CREATE" || engine == "sqlserver" && words[0] == "ALTER") {
		return false
	}
	for _, w := range words[1:] {
		switch w {
		case "PROCEDURE", "FUNCTION", "TRIGGER", "EVENT":
			return true
		case "PACKAGE", "TYPE":
			return engine == "oracle"
		case "TABLE", "VIEW", "INDEX", "DATABASE", "SCHEMA", "USER":
			return false
		}
	}
	return false
}

// splitAll splits an in-memory script.
func splitAll(text, engine string) []stmt {
	s := newSplitter(strings.NewReader(text), engine)
	var out []stmt
	for {
		st, err := s.next()
		if err != nil {
			return out
		}
		out = append(out, st)
	}
}

// pickAtCursor returns the statement under the caret, or the nearest one before it.
func pickAtCursor(stmts []stmt, cursor int) []stmt {
	var best *stmt
	for i := range stmts {
		st := &stmts[i]
		if cursor >= st.Start && cursor <= st.End {
			return []stmt{*st}
		}
		if st.End <= cursor {
			best = st
		}
	}
	if best == nil && len(stmts) > 0 {
		best = &stmts[0]
	}
	if best == nil {
		return nil
	}
	return []stmt{*best}
}

// utf16ToByte converts an editor offset (UTF-16 code units) to a byte offset.
func utf16ToByte(s string, n int) int {
	units := 0
	for i, r := range s {
		if units >= n {
			return i
		}
		units += len(utf16.Encode([]rune{r}))
	}
	return len(s)
}

// chooseStatements applies selection / caret / all rules to the console text.
func chooseStatements(req execReq, engine string, split func(string) []stmt) []stmt {
	text := req.Text
	if req.SelTo > req.SelFrom {
		from, to := utf16ToByte(text, req.SelFrom), utf16ToByte(text, req.SelTo)
		lineBase := strings.Count(text[:from], "\n")
		out := split(text[from:to])
		for i := range out {
			out[i].Line += lineBase
			out[i].Start += from
			out[i].End += from
		}
		return out
	}
	all := split(text)
	if req.Mode == "all" {
		return all
	}
	return pickAtCursor(all, utf16ToByte(text, req.Cursor))
}
