package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func (ss *session) mongoData(ctx context.Context, req dataReq) (dataResp, error) {
	c, err := ss.ds.mongoClient()
	if err != nil {
		return dataResp{}, err
	}
	filter, err := parseRelaxed(req.Filter)
	if err != nil {
		return dataResp{}, fmt.Errorf("filter: %w", err)
	}
	proj, err := parseRelaxed(req.Projection)
	if err != nil {
		return dataResp{}, fmt.Errorf("projection: %w", err)
	}
	sort, err := parseRelaxed(req.Order)
	if err != nil {
		return dataResp{}, fmt.Errorf("sort: %w", err)
	}
	start := time.Now()
	query := fmt.Sprintf("db.getCollection(%q).find(%s", req.Object, orDefault(req.Filter, "{}"))
	if strings.TrimSpace(req.Projection) != "" {
		query += ", " + req.Projection
	}
	query += ")"
	if strings.TrimSpace(req.Order) != "" {
		query += ".sort(" + req.Order + ")"
	}
	query += fmt.Sprintf(".skip(%d).limit(%d)", req.Page*req.Size, req.Size)
	var r result
	op := mongoOp{db: nsAt(req.NS, 0), coll: req.Object, method: "find", args: []any{filter, proj}, sort: sort, skip: int64(req.Page * req.Size), limit: int64(req.Size + 1)}
	if d, ok := proj.(bson.D); ok && len(d) == 0 {
		op.args = []any{filter}
	}
	if d, ok := sort.(bson.D); ok && len(d) == 0 {
		op.sort = nil
	}
	ss.mongoOp(ctx, c, op, req.Size, &r)
	if r.Error != "" {
		return dataResp{}, errors.New(r.Error)
	}
	if r.Docs == nil {
		r.Docs = []any{}
	}
	return dataResp{Query: query, Docs: r.Docs, Rows: [][]any{}, Columns: []column{}, HasMore: r.HasMore, Key: []string{"_id"}, Ms: time.Since(start).Milliseconds()}, nil
}

func (ss *session) mongoCount(ctx context.Context, req dataReq) (int64, error) {
	c, err := ss.ds.mongoClient()
	if err != nil {
		return 0, err
	}
	filter, err := parseRelaxed(req.Filter)
	if err != nil {
		return 0, err
	}
	return c.Database(nsAt(req.NS, 0)).Collection(req.Object).CountDocuments(ctx, filter)
}

// extValue converts a relaxed extended-JSON value from the browser into BSON.
func extValue(v any) (any, error) {
	b, err := json.Marshal(map[string]any{"v": v})
	if err != nil {
		return nil, err
	}
	var d bson.D
	if err := bson.UnmarshalExtJSON(b, false, &d); err != nil {
		return nil, err
	}
	return d[0].Value, nil
}

func (ss *session) mongoSubmit(ctx context.Context, req submitReq) ([]string, error) {
	c, err := ss.ds.mongoClient()
	if err != nil {
		return nil, err
	}
	coll := c.Database(nsAt(req.NS, 0)).Collection(req.Object)
	type op struct {
		preview string
		run     func() error
	}
	var ops []op
	js := func(v any) string { b, _ := json.Marshal(v); return string(b) }
	for _, u := range req.Updates {
		if _, ok := u.Key["_id"]; !ok {
			return nil, errors.New("document identity _id is missing; include _id in the projection")
		}
		id, err := extValue(u.Key["_id"])
		if err != nil {
			return nil, err
		}
		if whole, ok := u.Set["$doc"]; ok {
			doc, err := extValue(whole)
			if err != nil {
				return nil, err
			}
			ops = append(ops, op{fmt.Sprintf("db.getCollection(%q).replaceOne({_id: %s}, %s)", req.Object, js(u.Key["_id"]), js(whole)), func() error {
				res, err := coll.ReplaceOne(ctx, bson.D{{Key: "_id", Value: id}}, doc)
				if err == nil && res.MatchedCount != 1 {
					err = errors.New("document not found")
				}
				return err
			}})
			continue
		}
		set := bson.D{}
		unset := bson.D{}
		for _, k := range sortedKeys(u.Set, nil) {
			if u.Set[k] == nil {
				set = append(set, bson.E{Key: k, Value: nil})
				continue
			}
			if m, ok := u.Set[k].(map[string]any); ok && m["$unset"] == true {
				unset = append(unset, bson.E{Key: k, Value: ""})
				continue
			}
			v, err := extValue(u.Set[k])
			if err != nil {
				return nil, err
			}
			set = append(set, bson.E{Key: k, Value: v})
		}
		upd := bson.D{}
		if len(set) > 0 {
			upd = append(upd, bson.E{Key: "$set", Value: set})
		}
		if len(unset) > 0 {
			upd = append(upd, bson.E{Key: "$unset", Value: unset})
		}
		ops = append(ops, op{fmt.Sprintf("db.getCollection(%q).updateOne({_id: %s}, %s)", req.Object, js(u.Key["_id"]), string(rawJSON(mustRaw(upd)).(json.RawMessage))), func() error {
			res, err := coll.UpdateOne(ctx, bson.D{{Key: "_id", Value: id}}, upd)
			if err == nil && res.MatchedCount != 1 {
				err = errors.New("document not found")
			}
			return err
		}})
	}
	for _, ins := range req.Inserts {
		var doc any
		if whole, ok := ins["$doc"]; ok {
			if doc, err = extValue(whole); err != nil {
				return nil, err
			}
		} else {
			d := bson.D{}
			for _, k := range sortedKeys(ins, nil) {
				if ins[k] == nil || k == "_id" && ins[k] == "" {
					continue
				}
				v, err := extValue(ins[k])
				if err != nil {
					return nil, err
				}
				d = setPath(d, strings.Split(k, "."), v)
			}
			doc = d
		}
		ops = append(ops, op{fmt.Sprintf("db.getCollection(%q).insertOne(%s)", req.Object, string(rawJSON(mustRaw(doc)).(json.RawMessage))), func() error {
			_, err := coll.InsertOne(ctx, doc)
			return err
		}})
	}
	for _, del := range req.Deletes {
		if _, ok := del.Key["_id"]; !ok {
			return nil, errors.New("document identity _id is missing; include _id in the projection")
		}
		id, err := extValue(del.Key["_id"])
		if err != nil {
			return nil, err
		}
		ops = append(ops, op{fmt.Sprintf("db.getCollection(%q).deleteOne({_id: %s})", req.Object, js(del.Key["_id"])), func() error {
			res, err := coll.DeleteOne(ctx, bson.D{{Key: "_id", Value: id}})
			if err == nil && res.DeletedCount != 1 {
				err = errors.New("document not found")
			}
			return err
		}})
	}
	var previews []string
	for _, o := range ops {
		previews = append(previews, o.preview)
	}
	if req.Preview {
		return previews, nil
	}
	for _, o := range ops {
		if err := o.run(); err != nil {
			return previews, fmt.Errorf("%w\n%s", err, o.preview)
		}
	}
	return previews, nil
}

func mustRaw(v any) bson.Raw {
	b, err := bson.Marshal(v)
	if err != nil {
		b, _ = bson.Marshal(bson.D{})
	}
	return b
}

func setPath(d bson.D, path []string, v any) bson.D {
	for i, e := range d {
		if e.Key == path[0] {
			if len(path) == 1 {
				d[i].Value = v
				return d
			}
			sub, _ := e.Value.(bson.D)
			d[i].Value = setPath(sub, path[1:], v)
			return d
		}
	}
	if len(path) == 1 {
		return append(d, bson.E{Key: path[0], Value: v})
	}
	return append(d, bson.E{Key: path[0], Value: setPath(bson.D{}, path[1:], v)})
}

var sysDBs = regexp.MustCompile(`^(admin|local|config)$`)

func (d *dataSource) mongoChildren(ctx context.Context, req nodeReq) ([]node, error) {
	c, err := d.mongoClient()
	if err != nil {
		return nil, err
	}
	switch req.Kind {
	case "datasource":
		names, err := c.ListDatabaseNames(ctx, bson.D{})
		if err != nil {
			names = []string{d.mongoDefaultDB()} // no listDatabases privilege
		}
		var out []node
		for _, n := range names {
			out = append(out, node{Kind: "database", Name: n, NS: []string{n}})
		}
		return out, nil
	case "database":
		db := c.Database(nsAt(req.NS, 0))
		specs, err := db.ListCollectionSpecifications(ctx, bson.D{})
		if err != nil {
			return nil, err
		}
		var colls, views []node
		for _, s := range specs {
			if s.Type == "view" {
				views = append(views, node{Kind: "view", Name: s.Name, NS: req.NS, Object: s.Name})
				continue
			}
			n := node{Kind: "collection", Name: s.Name, NS: req.NS, Object: s.Name}
			cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			if cnt, err := db.Collection(s.Name).EstimatedDocumentCount(cctx); err == nil {
				n.Hover = fmt.Sprintf("~%d documents (metadata)", cnt)
			}
			cancel()
			colls = append(colls, n)
		}
		sortNodes(colls)
		sortNodes(views)
		return append(colls, views...), nil
	case "collection":
		specs, err := c.Database(nsAt(req.NS, 0)).Collection(req.Object).Indexes().ListSpecifications(ctx)
		if err != nil {
			return nil, err
		}
		var idx []node
		for _, s := range specs {
			b, _ := bson.MarshalExtJSON(s.KeysDocument, false, false)
			detail := string(b)
			if s.Unique != nil && *s.Unique {
				detail = "unique " + detail
			}
			idx = append(idx, node{Kind: "index", Name: s.Name, NS: req.NS, Object: req.Object, Detail: detail, Leaf: true})
		}
		return []node{folder("indexes", req.NS, req.Object, idx)}, nil
	}
	return nil, nil
}

func sortNodes(n []node) {
	for i := 1; i < len(n); i++ {
		for j := i; j > 0 && n[j].Name < n[j-1].Name; j-- {
			n[j], n[j-1] = n[j-1], n[j]
		}
	}
}

func (d *dataSource) mongoNames(ctx context.Context) ([]objName, error) {
	c, err := d.mongoClient()
	if err != nil {
		return nil, err
	}
	names, err := c.ListDatabaseNames(ctx, bson.D{})
	if err != nil {
		names = []string{d.mongoDefaultDB()}
	}
	out := []objName{}
	for _, db := range names {
		if sysDBs.MatchString(db) {
			continue
		}
		specs, err := c.Database(db).ListCollectionSpecifications(ctx, bson.D{})
		if err != nil {
			continue
		}
		for _, s := range specs {
			k := "collection"
			if s.Type == "view" {
				k = "view"
			}
			out = append(out, objName{Kind: k, NS: []string{db}, Name: s.Name})
		}
	}
	return out, nil
}
