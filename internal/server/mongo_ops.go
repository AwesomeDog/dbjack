package server

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

type mongoOp struct {
	db, coll string
	method   string
	args     []any
	sort     any
	skip     int64
	limit    int64
	project  any
	explain  string
}

func arg(args []any, i int) any {
	if i < len(args) {
		return args[i]
	}
	return nil
}

func docArg(args []any, i int) any {
	if v := arg(args, i); v != nil {
		return v
	}
	return bson.D{}
}

func buildMongoOp(st mstmt, db string) (mongoOp, error) {
	op := mongoOp{db: db}
	ch := st.chain
	if len(ch) < 2 || ch[0].name != "db" || ch[0].call {
		return op, errors.New("statements must start with db. (variables are not supported)")
	}
	rest := ch[1:]
	if rest[0].name == "getCollection" && rest[0].call {
		s, _ := arg(rest[0].args, 0).(string)
		op.coll = s
		rest = rest[1:]
	} else if !rest[0].call {
		op.coll = rest[0].name
		rest = rest[1:]
	}
	if len(rest) == 0 || !rest[0].call {
		return op, errors.New("expected a method call, e.g. db.collection.find()")
	}
	op.method, op.args = rest[0].name, rest[0].args
	for _, m := range rest[1:] {
		if !m.call {
			return op, fmt.Errorf("unsupported property .%s", m.name)
		}
		switch m.name {
		case "sort":
			op.sort = arg(m.args, 0)
		case "skip":
			op.skip = toInt(arg(m.args, 0))
		case "limit":
			op.limit = toInt(arg(m.args, 0))
		case "project", "projection":
			op.project = arg(m.args, 0)
		case "explain":
			op.explain = "queryPlanner"
			if s, ok := arg(m.args, 0).(string); ok {
				op.explain = s
			}
		case "pretty", "toArray":
		default:
			return op, fmt.Errorf("unsupported cursor method .%s()", m.name)
		}
	}
	return op, nil
}

func toInt(v any) int64 {
	switch x := v.(type) {
	case int32:
		return int64(x)
	case int64:
		return x
	case float64:
		return int64(x)
	}
	return 0
}

func writeError(raw bson.Raw) error {
	if we, err := raw.LookupErr("writeErrors"); err == nil {
		arr, _ := we.Array().Values()
		var msgs []string
		for _, v := range arr {
			msgs = append(msgs, v.Document().Lookup("errmsg").StringValue())
		}
		return errors.New(strings.Join(msgs, "; "))
	}
	if wc, err := raw.LookupErr("writeConcernError"); err == nil {
		return errors.New(wc.Document().Lookup("errmsg").StringValue())
	}
	return nil
}

func rawInt(raw bson.Raw, key string) int64 {
	v, err := raw.LookupErr(key)
	if err != nil {
		return 0
	}
	if n, ok := v.AsInt64OK(); ok {
		return n
	}
	return 0
}

func (ss *session) mongoOp(ctx context.Context, c *mongo.Client, op mongoOp, pageSize int, r *result) {
	db := c.Database(op.db)
	tag := commentTag(ss.id)
	fail := func(err error) {
		r.Error = err.Error()
		if ctx.Err() != nil {
			r.Error = "Execution cancelled (killOp)"
		}
	}
	cursorCmd := func(cmd bson.D) {
		if op.explain != "" {
			res, err := db.RunCommand(ctx, bson.D{{Key: "explain", Value: cmd}, {Key: "verbosity", Value: op.explain}}).Raw()
			if err != nil {
				fail(err)
				return
			}
			r.Docs = []any{rawJSON(res)}
			return
		}
		cur, err := db.RunCommandCursor(ctx, cmd)
		if err != nil {
			fail(err)
			return
		}
		defer cur.Close(context.Background())
		r.Docs = []any{}
		for cur.Next(ctx) {
			if pageSize >= 0 && len(r.Docs) >= pageSize {
				r.HasMore = true
				return
			}
			r.Docs = append(r.Docs, rawJSON(cur.Current))
		}
		if err := cur.Err(); err != nil {
			fail(err)
		}
	}
	run := func(cmd bson.D) bson.Raw {
		if op.explain != "" {
			res, err := db.RunCommand(ctx, bson.D{{Key: "explain", Value: cmd}, {Key: "verbosity", Value: op.explain}}).Raw()
			if err != nil {
				fail(err)
				return nil
			}
			r.Docs = []any{rawJSON(res)}
			return nil
		}
		res, err := db.RunCommand(ctx, cmd).Raw()
		if err != nil {
			fail(err)
			return nil
		}
		if err := writeError(res); err != nil {
			fail(err)
			return nil
		}
		return res
	}
	coll := op.coll
	needColl := func() bool {
		if coll == "" {
			fail(fmt.Errorf("db.%s() is not supported", op.method))
			return false
		}
		return true
	}
	a := op.args
	switch op.method {
	case "find", "findOne":
		if !needColl() {
			return
		}
		cmd := bson.D{{Key: "find", Value: coll}, {Key: "filter", Value: docArg(a, 0)}, {Key: "comment", Value: tag}}
		if p := arg(a, 1); p != nil {
			cmd = append(cmd, bson.E{Key: "projection", Value: p})
		} else if op.project != nil {
			cmd = append(cmd, bson.E{Key: "projection", Value: op.project})
		}
		if op.sort != nil {
			cmd = append(cmd, bson.E{Key: "sort", Value: op.sort})
		}
		if op.skip > 0 {
			cmd = append(cmd, bson.E{Key: "skip", Value: op.skip})
		}
		if op.method == "findOne" {
			op.limit = 1
		}
		if op.limit > 0 {
			cmd = append(cmd, bson.E{Key: "limit", Value: op.limit})
		}
		cursorCmd(cmd)
	case "aggregate":
		if !needColl() {
			return
		}
		pipeline := docArg(a, 0)
		if pa, ok := pipeline.(bson.A); ok && op.skip > 0 {
			pipeline = append(pa, bson.D{{Key: "$skip", Value: op.skip}})
		}
		cursorCmd(bson.D{{Key: "aggregate", Value: coll}, {Key: "pipeline", Value: pipeline}, {Key: "cursor", Value: bson.D{}}, {Key: "comment", Value: tag}})
	case "countDocuments":
		if !needColl() {
			return
		}
		pipe := bson.A{bson.D{{Key: "$match", Value: docArg(a, 0)}}, bson.D{{Key: "$group", Value: bson.D{{Key: "_id", Value: 1}, {Key: "n", Value: bson.D{{Key: "$sum", Value: 1}}}}}}}
		cur, err := db.Collection(coll).Aggregate(ctx, pipe, options.Aggregate().SetComment(tag))
		if err != nil {
			fail(err)
			return
		}
		defer cur.Close(context.Background())
		var n int64
		if cur.Next(ctx) {
			n = rawInt(cur.Current, "n")
		}
		r.Reply, r.HasReply = n, true
	case "estimatedDocumentCount", "count":
		if !needColl() {
			return
		}
		cmd := bson.D{{Key: "count", Value: coll}}
		if f := arg(a, 0); f != nil {
			cmd = append(cmd, bson.E{Key: "query", Value: f})
		}
		if res := run(cmd); res != nil {
			r.Reply, r.HasReply = rawInt(res, "n"), true
		}
	case "distinct":
		if !needColl() {
			return
		}
		key, _ := arg(a, 0).(string)
		if res := run(bson.D{{Key: "distinct", Value: coll}, {Key: "key", Value: key}, {Key: "query", Value: docArg(a, 1)}, {Key: "comment", Value: tag}}); res != nil {
			vals, _ := res.Lookup("values").Array().Values()
			r.Docs = []any{}
			for _, v := range vals {
				r.Docs = append(r.Docs, toJSON(v))
			}
		}
	case "insertOne", "insertMany":
		if !needColl() {
			return
		}
		var docs bson.A
		if op.method == "insertOne" {
			docs = bson.A{docArg(a, 0)}
		} else {
			docs, _ = arg(a, 0).(bson.A)
		}
		var ids bson.A
		for i, dv := range docs {
			doc, ok := dv.(bson.D)
			if !ok {
				fail(errors.New("documents must be objects"))
				return
			}
			var id any
			for _, e := range doc {
				if e.Key == "_id" {
					id = e.Value
				}
			}
			if id == nil {
				id = bson.NewObjectID()
				doc = append(bson.D{{Key: "_id", Value: id}}, doc...)
				docs[i] = doc
			}
			ids = append(ids, id)
		}
		if res := run(bson.D{{Key: "insert", Value: coll}, {Key: "documents", Value: docs}, {Key: "comment", Value: tag}}); res != nil {
			if op.method == "insertOne" {
				r.Docs = []any{toJSON(bson.D{{Key: "acknowledged", Value: true}, {Key: "insertedId", Value: ids[0]}})}
			} else {
				r.Docs = []any{toJSON(bson.D{{Key: "acknowledged", Value: true}, {Key: "insertedIds", Value: ids}})}
			}
			n := rawInt(res, "n")
			r.Affected = &n
		}
	case "updateOne", "updateMany", "replaceOne":
		if !needColl() {
			return
		}
		u := bson.D{{Key: "q", Value: docArg(a, 0)}, {Key: "u", Value: docArg(a, 1)}, {Key: "multi", Value: op.method == "updateMany"}}
		if opts, ok := arg(a, 2).(bson.D); ok {
			for _, e := range opts {
				if e.Key == "upsert" || e.Key == "arrayFilters" || e.Key == "hint" || e.Key == "collation" {
					u = append(u, e)
				}
			}
		}
		if res := run(bson.D{{Key: "update", Value: coll}, {Key: "updates", Value: bson.A{u}}, {Key: "comment", Value: tag}}); res != nil {
			out := bson.D{{Key: "acknowledged", Value: true}, {Key: "matchedCount", Value: rawInt(res, "n")}, {Key: "modifiedCount", Value: rawInt(res, "nModified")}}
			if up, err := res.LookupErr("upserted"); err == nil {
				vals, _ := up.Array().Values()
				if len(vals) > 0 {
					out = append(out, bson.E{Key: "upsertedId", Value: vals[0].Document().Lookup("_id")})
				}
			}
			r.Docs = []any{toJSON(out)}
			n := rawInt(res, "nModified")
			r.Affected = &n
		}
	case "deleteOne", "deleteMany":
		if !needColl() {
			return
		}
		limit := 0
		if op.method == "deleteOne" {
			limit = 1
		}
		if res := run(bson.D{{Key: "delete", Value: coll}, {Key: "deletes", Value: bson.A{bson.D{{Key: "q", Value: docArg(a, 0)}, {Key: "limit", Value: limit}}}}, {Key: "comment", Value: tag}}); res != nil {
			n := rawInt(res, "n")
			r.Docs = []any{toJSON(bson.D{{Key: "acknowledged", Value: true}, {Key: "deletedCount", Value: n}})}
			r.Affected = &n
		}
	case "createIndex":
		if !needColl() {
			return
		}
		keys, _ := arg(a, 0).(bson.D)
		var parts []string
		for _, e := range keys {
			parts = append(parts, e.Key+"_"+fmt.Sprint(e.Value))
		}
		spec := bson.D{{Key: "key", Value: keys}, {Key: "name", Value: strings.Join(parts, "_")}}
		if opts, ok := arg(a, 1).(bson.D); ok {
			for _, e := range opts {
				if e.Key == "name" {
					spec[1] = e
				} else {
					spec = append(spec, e)
				}
			}
		}
		if res := run(bson.D{{Key: "createIndexes", Value: coll}, {Key: "indexes", Value: bson.A{spec}}}); res != nil {
			r.Reply, r.HasReply = spec[1].Value, true
		}
	case "dropIndex":
		if !needColl() {
			return
		}
		if res := run(bson.D{{Key: "dropIndexes", Value: coll}, {Key: "index", Value: arg(a, 0)}}); res != nil {
			r.Docs = []any{rawJSON(res)}
		}
	case "getIndexes":
		if !needColl() {
			return
		}
		cursorCmd(bson.D{{Key: "listIndexes", Value: coll}})
	case "drop":
		if !needColl() {
			return
		}
		if res := run(bson.D{{Key: "drop", Value: coll}}); res != nil {
			r.Reply, r.HasReply = true, true
		}
	case "renameCollection":
		if !needColl() {
			return
		}
		to, _ := arg(a, 0).(string)
		if res := c.Database("admin").RunCommand(ctx, bson.D{{Key: "renameCollection", Value: op.db + "." + coll}, {Key: "to", Value: op.db + "." + to}}); res.Err() != nil {
			fail(res.Err())
		} else {
			r.Reply, r.HasReply = "ok", true
		}
	case "runCommand", "adminCommand":
		target := db
		if op.method == "adminCommand" {
			target = c.Database("admin")
		}
		cmd := arg(a, 0)
		if s, ok := cmd.(string); ok {
			cmd = bson.D{{Key: s, Value: 1}}
		}
		res, err := target.RunCommand(ctx, cmd).Raw()
		if err != nil {
			fail(err)
			return
		}
		r.Docs = []any{rawJSON(res)}
	case "getCollectionNames":
		names, err := db.ListCollectionNames(ctx, bson.D{})
		if err != nil {
			fail(err)
			return
		}
		r.Reply, r.HasReply = strings.Join(names, "\n"), true
	case "createCollection":
		name, _ := arg(a, 0).(string)
		cmd := bson.D{{Key: "create", Value: name}}
		if opts, ok := arg(a, 1).(bson.D); ok {
			cmd = append(cmd, opts...)
		}
		if res := run(cmd); res != nil {
			r.Docs = []any{rawJSON(res)}
		}
	case "dropDatabase":
		if res := run(bson.D{{Key: "dropDatabase", Value: 1}}); res != nil {
			r.Docs = []any{rawJSON(res)}
		}
	case "stats":
		if coll != "" {
			res, err := db.RunCommand(ctx, bson.D{{Key: "collStats", Value: coll}}).Raw()
			if err != nil {
				fail(err)
				return
			}
			r.Docs = []any{rawJSON(res)}
		} else if res := run(bson.D{{Key: "dbStats", Value: 1}}); res != nil {
			r.Docs = []any{rawJSON(res)}
		}
	default:
		fail(fmt.Errorf("unsupported method %s()", op.method))
	}
}
