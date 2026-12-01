package server

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode"

	"go.mongodb.org/mongo-driver/v2/bson"
)

type mtok struct {
	kind byte // i=ident n=number s=string p=punct r=regex e=eof
	text string
	nl   bool // preceded by a newline
	pos  int
}

type mparser struct {
	src  string
	toks []mtok
	i    int
}

func mlex(src string) ([]mtok, error) {
	var toks []mtok
	nl := false
	rs := []rune(src)
	byteOff := func(i int) int { return len(string(rs[:i])) }
	prevValue := func() bool {
		if len(toks) == 0 {
			return false
		}
		t := toks[len(toks)-1]
		return t.kind == 'i' || t.kind == 'n' || t.kind == 's' || t.text == ")" || t.text == "]" || t.text == "}"
	}
	for i := 0; i < len(rs); {
		c := rs[i]
		switch {
		case c == '\n':
			nl = true
			i++
		case unicode.IsSpace(c):
			i++
		case c == '/' && i+1 < len(rs) && rs[i+1] == '/':
			for i < len(rs) && rs[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(rs) && rs[i+1] == '*':
			i += 2
			for i+1 < len(rs) && !(rs[i] == '*' && rs[i+1] == '/') {
				if rs[i] == '\n' {
					nl = true
				}
				i++
			}
			i += 2
		case c == '/' && !prevValue():
			start := i
			i++
			for i < len(rs) && rs[i] != '/' {
				if rs[i] == '\\' {
					i++
				}
				i++
			}
			i++
			for i < len(rs) && unicode.IsLetter(rs[i]) {
				i++
			}
			toks = append(toks, mtok{kind: 'r', text: string(rs[start:min(i, len(rs))]), nl: nl, pos: byteOff(start)})
			nl = false
		case c == '"' || c == '\'' || c == '`':
			start := i
			var b strings.Builder
			i++
			for i < len(rs) && rs[i] != c {
				if rs[i] == '\\' && i+1 < len(rs) {
					i++
					switch rs[i] {
					case 'n':
						b.WriteRune('\n')
					case 't':
						b.WriteRune('\t')
					case 'r':
						b.WriteRune('\r')
					case 'u':
						if i+4 < len(rs) {
							if v, err := strconv.ParseUint(string(rs[i+1:i+5]), 16, 32); err == nil {
								b.WriteRune(rune(v))
								i += 4
							}
						}
					default:
						b.WriteRune(rs[i])
					}
					i++
					continue
				}
				b.WriteRune(rs[i])
				i++
			}
			if i >= len(rs) {
				return nil, fmt.Errorf("unterminated string at offset %d", byteOff(start))
			}
			i++
			toks = append(toks, mtok{kind: 's', text: b.String(), nl: nl, pos: byteOff(start)})
			nl = false
		case unicode.IsDigit(c) || (c == '-' || c == '.') && i+1 < len(rs) && unicode.IsDigit(rs[i+1]) && !prevValue():
			start := i
			i++
			for i < len(rs) && (unicode.IsDigit(rs[i]) || strings.ContainsRune(".eE+-xXabcdefABCDEF", rs[i])) {
				if (rs[i] == '+' || rs[i] == '-') && !(rs[i-1] == 'e' || rs[i-1] == 'E') {
					break
				}
				i++
			}
			toks = append(toks, mtok{kind: 'n', text: string(rs[start:i]), nl: nl, pos: byteOff(start)})
			nl = false
		case c == '_' || c == '$' || unicode.IsLetter(c):
			start := i
			for i < len(rs) && (rs[i] == '_' || rs[i] == '$' || unicode.IsLetter(rs[i]) || unicode.IsDigit(rs[i])) {
				i++
			}
			toks = append(toks, mtok{kind: 'i', text: string(rs[start:i]), nl: nl, pos: byteOff(start)})
			nl = false
		default:
			toks = append(toks, mtok{kind: 'p', text: string(c), nl: nl, pos: byteOff(i)})
			nl = false
			i++
		}
	}
	return append(toks, mtok{kind: 'e', pos: len(src), nl: true}), nil
}

func (p *mparser) peek() mtok { return p.toks[p.i] }

func (p *mparser) next() mtok {
	t := p.toks[p.i]
	if t.kind != 'e' {
		p.i++
	}
	return t
}

func (p *mparser) expect(s string) error {
	t := p.next()
	if t.text != s || (t.kind != 'p' && t.kind != 'i') {
		return fmt.Errorf("expected %q near offset %d, got %q", s, t.pos, t.text)
	}
	return nil
}

type mseg struct {
	name string
	call bool
	args []any
}

type mstmt struct {
	text       string
	start, end int
	use        string
	show       string
	chain      []mseg
}

func parseMongo(src string) ([]mstmt, error) {
	toks, err := mlex(src)
	if err != nil {
		return nil, err
	}
	p := &mparser{src: src, toks: toks}
	var out []mstmt
	for {
		for p.peek().text == ";" && p.peek().kind == 'p' {
			p.next()
		}
		t := p.peek()
		if t.kind == 'e' {
			return out, nil
		}
		st := mstmt{start: t.pos}
		switch {
		case t.kind == 'i' && t.text == "use":
			p.next()
			n := p.next()
			st.use = n.text
		case t.kind == 'i' && t.text == "show":
			p.next()
			st.show = p.next().text
		default:
			if t.kind != 'i' {
				return nil, fmt.Errorf("unexpected %q at offset %d", t.text, t.pos)
			}
			p.next()
			st.chain = []mseg{{name: t.text}}
			for {
				n := p.peek()
				if n.kind == 'p' && n.text == "." {
					p.next()
					id := p.next()
					if id.kind != 'i' {
						return nil, fmt.Errorf("expected name after '.' at offset %d", id.pos)
					}
					st.chain = append(st.chain, mseg{name: id.text})
					continue
				}
				if n.kind == 'p' && n.text == "(" && !n.nl {
					p.next()
					args, err := p.args(")")
					if err != nil {
						return nil, err
					}
					last := &st.chain[len(st.chain)-1]
					last.call, last.args = true, args
					continue
				}
				break
			}
		}
		prevEnd := p.toks[p.i-1]
		st.end = prevEnd.pos + len(prevEnd.text)
		if prevEnd.kind == 's' {
			st.end = p.toks[p.i].pos
			if p.toks[p.i].kind != 'e' {
				st.end = strings.LastIndexAny(src[:p.toks[p.i].pos], "\"'`") + 1
			}
		}
		if prevEnd.kind == 'p' {
			st.end = prevEnd.pos + 1
		}
		st.text = strings.TrimSpace(src[st.start:st.end])
		out = append(out, st)
		if n := p.peek(); n.kind != 'e' && !n.nl && n.text != ";" {
			return nil, fmt.Errorf("unexpected %q at offset %d", n.text, n.pos)
		}
	}
}

func (p *mparser) args(closing string) ([]any, error) {
	var out []any
	for {
		if t := p.peek(); t.kind == 'p' && t.text == closing {
			p.next()
			return out, nil
		}
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		out = append(out, v)
		t := p.next()
		if t.kind == 'p' && t.text == closing {
			return out, nil
		}
		if t.text != "," {
			return nil, fmt.Errorf("expected ',' or %q at offset %d, got %q", closing, t.pos, t.text)
		}
	}
}

func (p *mparser) value() (any, error) {
	t := p.next()
	switch t.kind {
	case 's':
		return t.text, nil
	case 'n':
		return parseNumber(t.text)
	case 'r':
		end := strings.LastIndex(t.text, "/")
		return bson.Regex{Pattern: t.text[1:end], Options: t.text[end+1:]}, nil
	case 'p':
		switch t.text {
		case "{":
			doc := bson.D{}
			for {
				k := p.next()
				if k.kind == 'p' && k.text == "}" {
					return doc, nil
				}
				if k.kind != 'i' && k.kind != 's' && k.kind != 'n' {
					return nil, fmt.Errorf("expected key at offset %d, got %q", k.pos, k.text)
				}
				if err := p.expect(":"); err != nil {
					return nil, err
				}
				v, err := p.value()
				if err != nil {
					return nil, err
				}
				doc = append(doc, bson.E{Key: k.text, Value: v})
				sep := p.next()
				if sep.kind == 'p' && sep.text == "}" {
					return doc, nil
				}
				if sep.text != "," {
					return nil, fmt.Errorf("expected ',' or '}' at offset %d, got %q", sep.pos, sep.text)
				}
			}
		case "[":
			args, err := p.args("]")
			if err != nil {
				return nil, err
			}
			if args == nil {
				args = []any{}
			}
			return bson.A(args), nil
		case "-":
			v, err := p.value()
			if err != nil {
				return nil, err
			}
			switch x := v.(type) {
			case int32:
				return -x, nil
			case int64:
				return -x, nil
			case float64:
				return -x, nil
			}
			return nil, fmt.Errorf("bad '-' at offset %d", t.pos)
		}
	case 'i':
		switch t.text {
		case "true":
			return true, nil
		case "false":
			return false, nil
		case "null", "undefined":
			return nil, nil
		case "Infinity":
			return math.Inf(1), nil
		case "NaN":
			return math.NaN(), nil
		case "MinKey":
			p.optCall()
			return bson.MinKey{}, nil
		case "MaxKey":
			p.optCall()
			return bson.MaxKey{}, nil
		case "new":
			return p.value()
		}
		if p.peek().text == "(" {
			p.next()
			args, err := p.args(")")
			if err != nil {
				return nil, err
			}
			return constructor(t.text, args)
		}
		return nil, fmt.Errorf("unsupported identifier %q at offset %d (variables are not supported)", t.text, t.pos)
	}
	return nil, fmt.Errorf("unexpected %q at offset %d", t.text, t.pos)
}

func (p *mparser) optCall() {
	if p.peek().text == "(" {
		p.next()
		p.args(")")
	}
}

func parseNumber(s string) (any, error) {
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") {
		n, err := strconv.ParseInt(s[2:], 16, 64)
		return n, err
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		if n >= math.MinInt32 && n <= math.MaxInt32 {
			return int32(n), nil
		}
		return n, nil
	}
	return strconv.ParseFloat(s, 64)
}

func constructor(name string, args []any) (any, error) {
	str := func(i int) string {
		if i < len(args) {
			if s, ok := args[i].(string); ok {
				return s
			}
			return fmt.Sprint(args[i])
		}
		return ""
	}
	switch name {
	case "ObjectId":
		if len(args) == 0 {
			return bson.NewObjectID(), nil
		}
		return bson.ObjectIDFromHex(str(0))
	case "ISODate", "Date":
		if len(args) == 0 {
			return bson.NewDateTimeFromTime(time.Now()), nil
		}
		if n, ok := args[0].(int64); ok {
			return bson.DateTime(n), nil
		}
		if n, ok := args[0].(int32); ok {
			return bson.DateTime(n), nil
		}
		for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02T15:04:05", "2006-01-02 15:04:05", "2006-01-02"} {
			if t, err := time.Parse(layout, str(0)); err == nil {
				return bson.NewDateTimeFromTime(t), nil
			}
		}
		return nil, fmt.Errorf("invalid date %q", str(0))
	case "NumberLong":
		return strconv.ParseInt(str(0), 10, 64)
	case "NumberInt":
		n, err := strconv.ParseInt(str(0), 10, 32)
		return int32(n), err
	case "NumberDecimal", "Decimal128":
		return bson.ParseDecimal128(str(0))
	case "UUID":
		b, err := hex.DecodeString(strings.ReplaceAll(str(0), "-", ""))
		if err != nil || len(b) != 16 {
			return nil, fmt.Errorf("invalid UUID %q", str(0))
		}
		return bson.Binary{Subtype: 4, Data: b}, nil
	case "BinData":
		sub, _ := strconv.Atoi(str(0))
		b, err := base64.StdEncoding.DecodeString(str(1))
		return bson.Binary{Subtype: byte(sub), Data: b}, err
	case "Timestamp":
		t, _ := strconv.ParseUint(str(0), 10, 32)
		i, _ := strconv.ParseUint(str(1), 10, 32)
		return bson.Timestamp{T: uint32(t), I: uint32(i)}, nil
	case "RegExp":
		return bson.Regex{Pattern: str(0), Options: str(1)}, nil
	}
	return nil, fmt.Errorf("unsupported function %s() (functions and variables are not supported)", name)
}

// parseRelaxed parses one relaxed-JSON value (filter / projection / sort inputs).
func parseRelaxed(s string) (any, error) {
	if strings.TrimSpace(s) == "" {
		return bson.D{}, nil
	}
	toks, err := mlex(s)
	if err != nil {
		return nil, err
	}
	p := &mparser{src: s, toks: toks}
	v, err := p.value()
	if err != nil {
		return nil, err
	}
	if p.peek().kind != 'e' {
		return nil, fmt.Errorf("unexpected %q", p.peek().text)
	}
	return v, nil
}
