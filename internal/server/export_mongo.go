package server

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"time"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func flattenDoc(prefix string, d bson.D, out map[string]any, keys *[]string, seen map[string]bool) {
	for _, e := range d {
		k := e.Key
		if prefix != "" {
			k = prefix + "." + e.Key
		}
		if sub, ok := e.Value.(bson.D); ok {
			flattenDoc(k, sub, out, keys, seen)
			continue
		}
		if !seen[k] {
			seen[k] = true
			*keys = append(*keys, k)
		}
		switch v := e.Value.(type) {
		case bson.A:
			out[k] = json.RawMessage(toJSON(v).(json.RawMessage))
		case bson.ObjectID:
			out[k] = v.Hex()
		case bson.DateTime:
			out[k] = v.Time().UTC().Format(time.RFC3339Nano)
		case bson.Decimal128:
			out[k] = v.String()
		case string, int32, int64, float64, bool, nil:
			out[k] = v
		default:
			if raw, ok := toJSON(v).(json.RawMessage); ok {
				out[k] = raw
			} else {
				out[k] = fmt.Sprint(v)
			}
		}
	}
}

func (d *dataSource) exportMongo(ctx context.Context, w io.Writer, spec exportSpec, coll string) error {
	c, err := d.mongoClient()
	if err != nil {
		return err
	}
	filter, err := parseRelaxed(spec.Filter)
	if err != nil {
		return err
	}
	opts := options.Find()
	if s, err := parseRelaxed(spec.Order); err == nil {
		if sd, ok := s.(bson.D); ok && len(sd) > 0 {
			opts.SetSort(sd)
		}
	}
	if len(spec.Columns) > 0 {
		proj := bson.D{}
		for _, c := range spec.Columns {
			proj = append(proj, bson.E{Key: c, Value: 1})
		}
		opts.SetProjection(proj)
	}
	cur, err := c.Database(nsAt(spec.NS, 0)).Collection(coll).Find(ctx, filter, opts)
	if err != nil {
		return err
	}
	defer cur.Close(context.Background())
	return writeCursor(ctx, cur, w, spec)
}

func writeCursor(ctx context.Context, cur *mongo.Cursor, w io.Writer, spec exportSpec) error {
	if spec.Format != "csv" {
		jw := &jsonWriter{w: w, ndjson: spec.Format == "ndjson"}
		jw.begin(nil)
		for cur.Next(ctx) {
			b, err := bson.MarshalExtJSON(cur.Current, false, false)
			if err != nil {
				return err
			}
			if err := jw.raw(string(b)); err != nil {
				return err
			}
		}
		if err := cur.Err(); err != nil {
			return err
		}
		return jw.end()
	}
	// CSV: columns from the requested list, else sampled from the first 100 documents.
	var buffered []map[string]any
	keys := append([]string(nil), spec.Columns...)
	seen := map[string]bool{}
	for _, k := range keys {
		seen[k] = true
	}
	cw := &csvWriter{w: csv.NewWriter(w), header: spec.Header}
	cw.w.Comma, _ = utf8.DecodeRuneInString(spec.Delimiter)
	emit := func(m map[string]any) error {
		vals := make([]any, len(keys))
		for i, k := range keys {
			vals[i] = m[k]
		}
		return cw.row(vals)
	}
	headerDone := false
	for cur.Next(ctx) {
		var doc bson.D
		if err := bson.Unmarshal(cur.Current, &doc); err != nil {
			return err
		}
		m := map[string]any{}
		sampleKeys := &keys
		if headerDone || len(spec.Columns) > 0 {
			var dummy []string
			sampleKeys = &dummy
		}
		flattenDoc("", doc, m, sampleKeys, seen)
		if headerDone {
			if err := emit(m); err != nil {
				return err
			}
			continue
		}
		buffered = append(buffered, m)
		if len(buffered) >= 100 {
			cw.begin(keys)
			for _, b := range buffered {
				emit(b)
			}
			buffered, headerDone = nil, true
		}
	}
	if !headerDone {
		cw.begin(keys)
		for _, b := range buffered {
			emit(b)
		}
	}
	if err := cur.Err(); err != nil {
		return err
	}
	return cw.end()
}

func (d *dataSource) exportMongoQuery(ctx context.Context, w io.Writer, spec exportSpec, ss *session) error {
	c, err := d.mongoClient()
	if err != nil {
		return err
	}
	ms, err := parseMongo(spec.Query)
	if err != nil {
		return err
	}
	if len(ms) > 1 && (spec.Format == "json" || spec.Format == "csv") {
		return fmt.Errorf("Execute to File: %s supports one result set only; select a single statement", spec.Format)
	}
	db := nsAt(spec.NS, 0)
	for _, m := range ms {
		op, err := buildMongoOp(m, db)
		if err != nil {
			return err
		}
		var cmd bson.D
		switch op.method {
		case "find":
			cmd = bson.D{{Key: "find", Value: op.coll}, {Key: "filter", Value: docArg(op.args, 0)}}
			if p := arg(op.args, 1); p != nil {
				cmd = append(cmd, bson.E{Key: "projection", Value: p})
			}
			if op.sort != nil {
				cmd = append(cmd, bson.E{Key: "sort", Value: op.sort})
			}
			if op.skip > 0 {
				cmd = append(cmd, bson.E{Key: "skip", Value: op.skip})
			}
			if op.limit > 0 {
				cmd = append(cmd, bson.E{Key: "limit", Value: op.limit})
			}
		case "aggregate":
			cmd = bson.D{{Key: "aggregate", Value: op.coll}, {Key: "pipeline", Value: docArg(op.args, 0)}, {Key: "cursor", Value: bson.D{}}}
		default:
			return fmt.Errorf("Execute to File supports find() and aggregate(), not %s()", op.method)
		}
		cur, err := c.Database(db).RunCommandCursor(ctx, cmd)
		if err != nil {
			return err
		}
		err = writeCursor(ctx, cur, w, spec)
		cur.Close(context.Background())
		if err != nil {
			return err
		}
	}
	return nil
}
