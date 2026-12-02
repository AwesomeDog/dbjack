package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/x/mongo/driver/connstring"
)

func (d *dataSource) mongoClient() (*mongo.Client, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.mongo != nil {
		return d.mongo, nil
	}
	c, err := mongo.Connect(options.Client().ApplyURI(d.raw))
	if err != nil {
		return nil, err
	}
	d.mongo = c
	return c, nil
}

func (d *dataSource) mongoDefaultDB() string {
	if cs, err := connstring.Parse(d.raw); err == nil && cs.Database != "" {
		return cs.Database
	}
	return "test"
}

func commentTag(session string) string { return "dbjack:" + session }

// mongoKill kills server operations tagged with the session comment.
func (d *dataSource) mongoKill(session string) string {
	c, err := d.mongoClient()
	if err != nil {
		return err.Error()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var res struct {
		Inprog []bson.M `bson:"inprog"`
	}
	cmd := bson.D{{Key: "currentOp", Value: true}, {Key: "command.comment", Value: commentTag(session)}}
	if err := c.Database("admin").RunCommand(ctx, cmd).Decode(&res); err != nil {
		return "killOp failed: " + err.Error()
	}
	if len(res.Inprog) == 0 {
		return "no running operation found"
	}
	var ids []string
	for _, op := range res.Inprog {
		if err := c.Database("admin").RunCommand(ctx, bson.D{{Key: "killOp", Value: 1}, {Key: "op", Value: op["opid"]}}).Err(); err != nil {
			return "killOp failed: " + err.Error()
		}
		ids = append(ids, fmt.Sprint(op["opid"]))
	}
	return "killOp " + strings.Join(ids, ", ")
}

// bigSafe keeps int64 values beyond 2^53 exact for the browser by emitting {"$numberLong": "…"}.
func bigSafe(v any) any {
	switch x := v.(type) {
	case bson.D:
		for i := range x {
			x[i].Value = bigSafe(x[i].Value)
		}
		return x
	case bson.A:
		for i := range x {
			x[i] = bigSafe(x[i])
		}
		return x
	case int64:
		if x > maxSafe || x < -maxSafe {
			return bson.D{{Key: "$numberLong", Value: strconv.FormatInt(x, 10)}}
		}
	}
	return v
}

func toJSON(v any) any {
	b, err := bson.MarshalExtJSON(bson.D{{Key: "v", Value: bigSafe(v)}}, false, false)
	if err != nil {
		return fmt.Sprint(v)
	}
	var m struct {
		V json.RawMessage `json:"v"`
	}
	json.Unmarshal(b, &m)
	return m.V
}

func rawJSON(r bson.Raw) any {
	var d bson.D
	if bson.Unmarshal(r, &d) == nil {
		if b, err := bson.MarshalExtJSON(bigSafe(d), false, false); err == nil {
			return json.RawMessage(b)
		}
	}
	b, err := bson.MarshalExtJSON(r, false, false)
	if err != nil {
		return r.String()
	}
	return json.RawMessage(b)
}

func (ss *session) execMongo(ctx context.Context, req execReq) (execResp, error) {
	d := ss.ds
	c, err := d.mongoClient()
	if err != nil {
		return execResp{}, err
	}
	if len(req.NS) > 0 && req.NS[0] != "" {
		ss.mdb = req.NS[0]
	}
	if ss.mdb == "" {
		ss.mdb = d.mongoDefaultDB()
	}
	var parseErr error
	stmts := chooseStatements(req, "mongodb", func(t string) []stmt {
		ms, err := parseMongo(t)
		if err != nil {
			parseErr = err
			return nil
		}
		out := make([]stmt, len(ms))
		for i, m := range ms {
			out[i] = stmt{Text: m.text, Start: m.start, End: m.end, Line: strings.Count(t[:m.start], "\n") + 1}
		}
		return out
	})
	resp := execResp{Results: []result{}}
	if parseErr != nil {
		resp.Results = append(resp.Results, result{Statement: req.Text, Line: 1, Error: "SyntaxError: " + parseErr.Error()})
		resp.NS = []string{ss.mdb}
		return resp, nil
	}
	for _, st := range stmts {
		ns := []string{ss.mdb}
		r := ss.mongoRun(ctx, c, st, req.PageSize, 0, req.Mode)
		r.NS = ns
		resp.Results = append(resp.Results, r)
		if r.Error != "" && req.OnError != "skip" || ctx.Err() != nil {
			break
		}
	}
	resp.NS = []string{ss.mdb}
	return resp, nil
}

func (ss *session) mongoRun(ctx context.Context, c *mongo.Client, st stmt, pageSize int, skip int64, mode string) result {
	r := result{Statement: st.Text, Line: st.Line}
	start := time.Now()
	defer func() { r.Ms = time.Since(start).Milliseconds() }()
	ms, err := parseMongo(st.Text)
	if err != nil || len(ms) != 1 {
		if err == nil {
			err = errors.New("expected one statement")
		}
		r.Error = "SyntaxError: " + err.Error()
		return r
	}
	m := ms[0]
	switch {
	case m.use != "":
		ss.mdb = m.use
		r.Reply, r.HasReply = "switched to db "+m.use, true
		return r
	case m.show != "":
		switch m.show {
		case "dbs", "databases":
			res, err := c.ListDatabases(ctx, bson.D{})
			if err != nil {
				r.Error = err.Error()
				return r
			}
			for _, db := range res.Databases {
				r.Docs = append(r.Docs, map[string]any{"name": db.Name, "sizeOnDisk": db.SizeOnDisk, "empty": db.Empty})
			}
		case "collections", "tables":
			names, err := c.Database(ss.mdb).ListCollectionNames(ctx, bson.D{})
			if err != nil {
				r.Error = err.Error()
				return r
			}
			r.Reply, r.HasReply = strings.Join(names, "\n"), true
		default:
			r.Error = "unsupported: show " + m.show
		}
		return r
	}
	op, err := buildMongoOp(m, ss.mdb)
	if err != nil {
		r.Error = err.Error()
		return r
	}
	if mode == "plan" || mode == "analyse" {
		op.explain = map[string]string{"plan": "queryPlanner", "analyse": "executionStats"}[mode]
	}
	op.skip += skip
	ss.mongoOp(ctx, c, op, pageSize, &r)
	r.Refetchable = op.method == "find" || op.method == "aggregate"
	r.Explain = op.explain != ""
	r.DDL = op.method == "drop" || op.method == "createCollection" || op.method == "dropDatabase" || op.method == "renameCollection"
	return r
}

func (ss *session) fetchMongo(ctx context.Context, req fetchReq) result {
	c, err := ss.ds.mongoClient()
	if err != nil {
		return result{Error: err.Error()}
	}
	if len(req.NS) > 0 {
		ss.mdb = req.NS[0]
	}
	return ss.mongoRun(ctx, c, stmt{Text: req.Statement, Line: 1}, req.Limit, int64(req.Offset), "")
}
