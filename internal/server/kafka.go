package server

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/twmb/franz-go/pkg/kadm"
	"github.com/twmb/franz-go/pkg/kgo"
	"github.com/twmb/franz-go/pkg/kmsg"
	"github.com/twmb/franz-go/pkg/sasl/plain"
	"github.com/twmb/franz-go/pkg/sasl/scram"
)

// Kafka follows DataGrip's Kafka plugin: topics and consumer groups in Database Explorer,
// a Consumer per topic (its Data Editor tab) and Producer tabs. There is no query language.

// kafkaOpts reads kafka://[user:pass@]host:port[,host:port…]?sasl=…&tls=true.
func (d *dataSource) kafkaOpts() ([]kgo.Opt, error) {
	q := d.uri.Query()
	opts := []kgo.Opt{kgo.SeedBrokers(strings.Split(d.uri.Host, ",")...)}
	if q.Get("tls") == "true" || q.Has("tlsCAFile") || q.Has("tlsInsecure") {
		cfg, err := uriTLS(q)
		if err != nil {
			return nil, err
		}
		opts = append(opts, kgo.DialTLSConfig(cfg))
	}
	if u := d.uri.User; u != nil {
		pass, _ := u.Password()
		switch m := strings.ToLower(q.Get("sasl")); m {
		case "", "plain":
			opts = append(opts, kgo.SASL(plain.Auth{User: u.Username(), Pass: pass}.AsMechanism()))
		case "scram-sha-256":
			opts = append(opts, kgo.SASL(scram.Auth{User: u.Username(), Pass: pass}.AsSha256Mechanism()))
		case "scram-sha-512":
			opts = append(opts, kgo.SASL(scram.Auth{User: u.Username(), Pass: pass}.AsSha512Mechanism()))
		default:
			return nil, fmt.Errorf("kafka: unsupported sasl=%s (want plain, scram-sha-256 or scram-sha-512)", m)
		}
	}
	return opts, nil
}

// kafkaAdmin wraps the shared metadata / admin client.
func (d *dataSource) kafkaAdmin() (*kadm.Client, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.kafka == nil {
		opts, err := d.kafkaOpts()
		if err != nil {
			return nil, err
		}
		if d.kafka, err = kgo.NewClient(opts...); err != nil {
			return nil, err
		}
	}
	return kadm.NewClient(d.kafka), nil
}

// kafkaClient opens a client for one Consumer / Producer run; the caller closes it.
func (d *dataSource) kafkaClient(extra ...kgo.Opt) (*kgo.Client, error) {
	opts, err := d.kafkaOpts()
	if err != nil {
		return nil, err
	}
	return kgo.NewClient(append(opts, extra...)...)
}

func (s *server) kafkaSource(w http.ResponseWriter, id string) *dataSource {
	d := s.byID[id]
	if d == nil || d.Engine != "kafka" {
		writeErr(w, errors.New("unknown data source"))
		return nil
	}
	return d
}

func (d *dataSource) kafkaPing(ctx context.Context) (string, error) {
	adm, err := d.kafkaAdmin()
	if err != nil {
		return "", err
	}
	m, err := adm.BrokerMetadata(ctx)
	if err != nil {
		return "", err
	}
	v := "Kafka"
	if vs, err := adm.ApiVersions(ctx); err == nil {
		for _, b := range vs.Sorted() {
			if b.Err == nil {
				v += " " + b.VersionGuess()
				break
			}
		}
	}
	return fmt.Sprintf("%s · %d broker(s) · cluster %s", v, len(m.Brokers), m.Cluster), nil
}

// kafkaChildren lists the data source's two folders: topics and consumer groups.
func (d *dataSource) kafkaChildren(ctx context.Context, req nodeReq) ([]node, error) {
	if req.Kind != "datasource" {
		return nil, nil
	}
	adm, err := d.kafkaAdmin()
	if err != nil {
		return nil, err
	}
	topics, err := adm.ListTopicsWithInternal(ctx)
	if err != nil {
		return nil, err
	}
	// Offsets only feed the hover statistics; a failure leaves them out.
	start, _ := adm.ListStartOffsets(ctx, topics.Names()...)
	end, _ := adm.ListEndOffsets(ctx, topics.Names()...)
	none := []string{}
	var tn []node
	for _, t := range topics.Sorted() {
		var msgs int64
		rf := 0
		for p, pd := range t.Partitions {
			s, ok1 := start.Lookup(t.Topic, p)
			e, ok2 := end.Lookup(t.Topic, p)
			if ok1 && ok2 && s.Err == nil && e.Err == nil {
				msgs += e.Offset - s.Offset
			}
			rf = len(pd.Replicas)
		}
		n := node{Kind: "topic", Name: t.Topic, NS: none, Object: t.Topic, Leaf: true,
			Hover: fmt.Sprintf("%d messages · %d partitions · replication factor %d (statistics)", msgs, len(t.Partitions), rf)}
		if t.IsInternal {
			n.Detail = "internal"
		}
		if t.Err != nil {
			n.Hover = t.Err.Error()
		}
		tn = append(tn, n)
	}
	sort.SliceStable(tn, func(i, j int) bool { return tn[i].Detail == "" && tn[j].Detail != "" })
	groups, err := adm.ListGroups(ctx)
	if err != nil {
		return nil, err
	}
	var gn []node
	for _, g := range groups.Sorted() {
		gn = append(gn, node{Kind: "group", Name: g.Group, NS: none, Object: g.Group, Leaf: true, Detail: strings.ToLower(g.State)})
	}
	return []node{folder("topics", none, "", tn), folder("consumer groups", none, "", gn)}, nil
}

func (d *dataSource) kafkaNames(ctx context.Context) ([]objName, error) {
	nodes, err := d.kafkaChildren(ctx, nodeReq{Kind: "datasource"})
	out := []objName{}
	for _, f := range nodes {
		for _, n := range f.Children {
			out = append(out, objName{Kind: n.Kind, NS: n.NS, Name: n.Name})
		}
	}
	return out, err
}

// kafkaDDL shows the command that recreates the topic, then its partitions and configuration.
func (d *dataSource) kafkaDDL(ctx context.Context, topic string) (string, error) {
	adm, err := d.kafkaAdmin()
	if err != nil {
		return "", err
	}
	td, err := adm.ListTopicsWithInternal(ctx, topic)
	if err != nil {
		return "", err
	}
	t := td[topic]
	if t.Err != nil {
		return "", t.Err
	}
	cfgs, err := adm.DescribeTopicConfigs(ctx, topic)
	if err != nil {
		return "", err
	}
	rc, err := cfgs.On(topic, nil)
	if err == nil {
		err = rc.Err
	}
	if err != nil {
		return "", err
	}
	start, _ := adm.ListStartOffsets(ctx, topic)
	end, _ := adm.ListEndOffsets(ctx, topic)
	parts := t.Partitions.Sorted()
	rf := 0
	if len(parts) > 0 {
		rf = len(parts[0].Replicas)
	}
	sort.Slice(rc.Configs, func(i, j int) bool { return rc.Configs[i].Key < rc.Configs[j].Key })
	ids := func(v []int32) string { return strings.ReplaceAll(strings.Trim(fmt.Sprint(v), "[]"), " ", ",") }
	var b strings.Builder
	fmt.Fprintf(&b, "kafka-topics.sh --create --topic %s --partitions %d --replication-factor %d", topic, len(parts), rf)
	for _, c := range rc.Configs {
		if c.Source == kmsg.ConfigSourceDynamicTopicConfig {
			fmt.Fprintf(&b, " \\\n  --config %s=%s", c.Key, c.MaybeValue())
		}
	}
	b.WriteString("\n\n")
	tw := tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "# Partition\tLeader\tReplicas\tIn-sync replicas\tStart offset\tEnd offset")
	for _, p := range parts {
		s, _ := start.Lookup(topic, p.Partition)
		e, _ := end.Lookup(topic, p.Partition)
		fmt.Fprintf(tw, "# %d\t%d\t%s\t%s\t%d\t%d\n", p.Partition, p.Leader, ids(p.Replicas), ids(p.ISR), s.Offset, e.Offset)
	}
	tw.Flush()
	b.WriteString("\n")
	tw = tabwriter.NewWriter(&b, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "# Configuration\tSource")
	for _, c := range rc.Configs {
		v := c.MaybeValue()
		if c.Sensitive {
			v = "(sensitive)"
		}
		fmt.Fprintf(tw, "# %s=%s\t%s\n", c.Key, v, strings.ToLower(c.Source.String()))
	}
	tw.Flush()
	return b.String(), nil
}

func (s *server) handleKafkaTopic(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DS          string `json:"ds"`
		Op          string `json:"op"`
		Topic       string `json:"topic"`
		Partitions  int32  `json:"partitions"`
		Replication int16  `json:"replicationFactor"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := s.kafkaSource(w, req.DS)
	if d == nil {
		return
	}
	ctx := r.Context()
	adm, err := d.kafkaAdmin()
	if err != nil {
		writeErr(w, err)
		return
	}
	var msg string
	switch req.Op {
	case "create": // -1 = broker default
		_, err = adm.CreateTopic(ctx, req.Partitions, req.Replication, nil, req.Topic)
		msg = "Created topic " + req.Topic
	case "delete":
		_, err = adm.DeleteTopic(ctx, req.Topic)
		msg = "Deleted topic " + req.Topic
	case "clear": // delete records up to the high watermark of every partition
		var end kadm.ListedOffsets
		var res kadm.DeleteRecordsResponses
		if end, err = adm.ListEndOffsets(ctx, req.Topic); err == nil {
			if res, err = adm.DeleteRecords(ctx, end.Offsets()); err == nil {
				res.Each(func(x kadm.DeleteRecordsResponse) {
					if x.Err != nil && err == nil {
						err = fmt.Errorf("partition %d: %w", x.Partition, x.Err)
					}
				})
			}
		}
		msg = "Cleared topic " + req.Topic
	default:
		err = fmt.Errorf("unknown op %q", req.Op)
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]string{"message": msg})
}

func (s *server) handleKafkaGroup(w http.ResponseWriter, r *http.Request) {
	var req struct {
		DS    string `json:"ds"`
		Op    string `json:"op"`
		Group string `json:"group"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	d := s.kafkaSource(w, req.DS)
	if d == nil {
		return
	}
	ctx := r.Context()
	adm, err := d.kafkaAdmin()
	if err != nil {
		writeErr(w, err)
		return
	}
	if req.Op == "delete" {
		if _, err := adm.DeleteGroup(ctx, req.Group); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, map[string]string{"message": "Deleted consumer group " + req.Group})
		return
	}
	lags, err := adm.Lag(ctx, req.Group)
	if err != nil {
		writeErr(w, err)
		return
	}
	l := lags[req.Group]
	if err := l.Error(); err != nil {
		writeErr(w, err)
		return
	}
	rows := [][]any{}
	for _, m := range l.Lag.Sorted() {
		var commit, member, host any
		if m.Commit.At >= 0 {
			commit = m.Commit.At
		}
		if m.Member != nil {
			member, host = m.Member.ClientID, m.Member.ClientHost
		}
		rows = append(rows, []any{m.Topic, m.Partition, commit, m.End.Offset, m.Lag, member, host})
	}
	writeJSON(w, map[string]any{"state": l.State, "protocol": l.Protocol, "members": len(l.Members), "rows": rows})
}

// Key / Value types of the Consumer and Producer, as in DataGrip.
func kafkaDecode(b []byte, typ string) any {
	if b == nil {
		return nil
	}
	switch {
	case typ == "json" && json.Valid(b) && len(b) <= maxCell:
		return json.RawMessage(b)
	case typ == "long" && len(b) == 8:
		return int64(binary.BigEndian.Uint64(b))
	case typ == "double" && len(b) == 8:
		return floatCell(math.Float64frombits(binary.BigEndian.Uint64(b)))
	case typ == "float" && len(b) == 4:
		return floatCell(float64(math.Float32frombits(binary.BigEndian.Uint32(b))))
	case typ == "base64":
		return strCell(base64.StdEncoding.EncodeToString(b))
	case printable(b):
		return strCell(string(b))
	}
	return binCell(b)
}

func kafkaEncode(text, typ string) ([]byte, error) {
	switch typ {
	case "null":
		return nil, nil
	case "json":
		if !json.Valid([]byte(text)) {
			return nil, errors.New("not valid JSON")
		}
	case "long":
		n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
		return binary.BigEndian.AppendUint64(nil, uint64(n)), err
	case "double":
		f, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
		return binary.BigEndian.AppendUint64(nil, math.Float64bits(f)), err
	case "float":
		f, err := strconv.ParseFloat(strings.TrimSpace(text), 32)
		return binary.BigEndian.AppendUint32(nil, math.Float32bits(float32(f))), err
	case "base64":
		return base64.StdEncoding.DecodeString(strings.TrimSpace(text))
	}
	return []byte(text), nil
}

// kafkaRow is one record as a Data row: Timestamp (ms), Key, Value, Partition, Offset, Headers.
func kafkaRow(rec *kgo.Record, keyType, valueType string) []any {
	h := map[string]any{}
	for _, x := range rec.Headers {
		h[x.Key] = kafkaDecode(x.Value, "string")
	}
	return []any{rec.Timestamp.UnixMilli(), kafkaDecode(rec.Key, keyType), kafkaDecode(rec.Value, valueType), rec.Partition, rec.Offset, h}
}

type kafkaConsumeReq struct {
	DS         string  `json:"ds"`
	Topic      string  `json:"topic"`
	KeyType    string  `json:"keyType"`
	ValueType  string  `json:"valueType"`
	From       string  `json:"from"` // now | beginning | offset | time | group
	Offset     int64   `json:"offset"`
	Time       int64   `json:"time"` // ms
	Group      string  `json:"group"`
	Limit      string  `json:"limit"` // none | count | time
	Count      int     `json:"count"`
	Until      int64   `json:"until"`  // ms
	Filter     string  `json:"filter"` // "" | key | value | headers
	Text       string  `json:"text"`
	Partitions []int32 `json:"partitions"`
}

// handleKafkaConsume streams records as ndjson ({"records": rows} … {"done": reason} / {"error": …})
// until the Limit is reached or the request goes away (Stop, page closed).
func (s *server) handleKafkaConsume(w http.ResponseWriter, r *http.Request) {
	var req kafkaConsumeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.kafkaSource(w, req.DS)
	if d == nil {
		return
	}
	ctx := r.Context()
	started := time.Now().UnixMilli()
	start, end, err := d.kafkaStartOffsets(ctx, req)
	if err != nil {
		writeErr(w, err)
		return
	}
	offsets := map[int32]kgo.Offset{}
	for p, o := range start {
		offsets[p] = kgo.NewOffset().At(o)
	}
	cl, err := d.kafkaClient(kgo.ConsumePartitions(map[string]map[int32]kgo.Offset{req.Topic: offsets}))
	if err != nil {
		writeErr(w, err)
		return
	}
	defer cl.Close()

	w.Header().Set("Content-Type", "application/x-ndjson")
	flusher, _ := w.(http.Flusher)
	enc := json.NewEncoder(w)
	send := func(ev map[string]any) {
		enc.Encode(ev)
		if flusher != nil {
			flusher.Flush()
		}
	}
	// A Date limit in the past also ends a partition once it reaches its end offset at start.
	stopped := map[int32]bool{}
	pastUntil := req.Limit == "time" && req.Until <= started
	stop := func(p int32) {
		stopped[p] = true
		cl.PauseFetchPartitions(map[string][]int32{req.Topic: {p}})
	}
	for p := range start {
		if pastUntil && start[p] >= end[p] {
			stop(p)
		}
	}
	n := 0
	send(map[string]any{"partitions": len(start)})
	for {
		done := ""
		if len(stopped) == len(start) {
			done = "reached the end date"
		}
		var batch [][]any
		if done == "" {
			fs := cl.PollRecords(ctx, 1000)
			if ctx.Err() != nil {
				return
			}
			if errs := fs.Errors(); len(errs) > 0 {
				send(map[string]any{"error": fmt.Sprintf("partition %d: %v", errs[0].Partition, errs[0].Err)})
				return
			}
			fs.EachRecord(func(rec *kgo.Record) {
				if done != "" || stopped[rec.Partition] {
					return
				}
				if req.Limit == "time" && rec.Timestamp.UnixMilli() > req.Until {
					stop(rec.Partition)
					return
				}
				if pastUntil && rec.Offset+1 >= end[rec.Partition] {
					stop(rec.Partition)
				}
				if !kafkaMatch(rec, req.Filter, req.Text) {
					return
				}
				batch = append(batch, kafkaRow(rec, req.KeyType, req.ValueType))
				if n++; req.Limit == "count" && n >= req.Count {
					done = fmt.Sprintf("reached %d records", n)
				}
			})
		}
		if len(batch) > 0 {
			send(map[string]any{"records": batch})
		}
		if done != "" {
			send(map[string]any{"done": done})
			return
		}
	}
}

func kafkaMatch(rec *kgo.Record, filter, text string) bool {
	switch filter {
	case "key":
		return strings.Contains(string(rec.Key), text)
	case "value":
		return strings.Contains(string(rec.Value), text)
	case "headers":
		for _, h := range rec.Headers {
			if strings.Contains(h.Key, text) || strings.Contains(string(h.Value), text) {
				return true
			}
		}
		return false
	}
	return true
}

// kafkaStartOffsets resolves Start from into an absolute offset per selected partition,
// and returns the end offsets at start.
func (d *dataSource) kafkaStartOffsets(ctx context.Context, req kafkaConsumeReq) (map[int32]int64, map[int32]int64, error) {
	adm, err := d.kafkaAdmin()
	if err != nil {
		return nil, nil, err
	}
	lo, err := adm.ListStartOffsets(ctx, req.Topic)
	if err != nil {
		return nil, nil, err
	}
	hi, err := adm.ListEndOffsets(ctx, req.Topic)
	if err != nil {
		return nil, nil, err
	}
	var at kadm.ListedOffsets
	var committed kadm.OffsetResponses
	switch req.From {
	case "time":
		at, err = adm.ListOffsetsAfterMilli(ctx, req.Time, req.Topic)
	case "group":
		committed, err = adm.FetchOffsets(ctx, req.Group)
	}
	if err != nil {
		return nil, nil, err
	}
	all := lo[req.Topic]
	parts := req.Partitions
	if len(parts) == 0 {
		for p := range all {
			parts = append(parts, p)
		}
	}
	start, end := map[int32]int64{}, map[int32]int64{}
	for _, p := range parts {
		l, ok := all[p]
		h, _ := hi.Lookup(req.Topic, p)
		if err := cmp.Or(l.Err, h.Err); !ok || err != nil {
			if err == nil {
				err = errors.New("no such partition")
			}
			return nil, nil, fmt.Errorf("%s partition %d: %w", req.Topic, p, err)
		}
		o := h.Offset // Now; also the fallback when nothing is found
		switch req.From {
		case "beginning":
			o = l.Offset
		case "offset":
			o = max(l.Offset, min(h.Offset, req.Offset))
		case "time":
			if x, ok := at.Lookup(req.Topic, p); ok && x.Err == nil && x.Offset >= 0 {
				o = x.Offset
			}
		case "group":
			if x, ok := committed.Lookup(req.Topic, p); ok && x.Err == nil && x.At >= 0 {
				o = x.At
			}
		}
		start[p], end[p] = o, h.Offset
	}
	return start, end, nil
}

type kafkaProduceReq struct {
	DS          string      `json:"ds"`
	Topic       string      `json:"topic"`
	KeyType     string      `json:"keyType"`
	Key         string      `json:"key"`
	ValueType   string      `json:"valueType"`
	Value       string      `json:"value"`
	Headers     [][2]string `json:"headers"`
	Partition   *int32      `json:"partition"`
	Compression string      `json:"compression"` // none | gzip | snappy | lz4 | zstd
	Idempotence bool        `json:"idempotence"`
	Acks        string      `json:"acks"` // none | leader | all
}

func (s *server) handleKafkaProduce(w http.ResponseWriter, r *http.Request) {
	var req kafkaProduceReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.kafkaSource(w, req.DS)
	if d == nil {
		return
	}
	rec := &kgo.Record{Topic: req.Topic}
	var err error
	if rec.Key, err = kafkaEncode(req.Key, req.KeyType); err != nil {
		writeErr(w, fmt.Errorf("Key: %w", err))
		return
	}
	if rec.Value, err = kafkaEncode(req.Value, req.ValueType); err != nil {
		writeErr(w, fmt.Errorf("Value: %w", err))
		return
	}
	for _, h := range req.Headers {
		rec.Headers = append(rec.Headers, kgo.RecordHeader{Key: h[0], Value: []byte(h[1])})
	}
	codec := map[string]kgo.CompressionCodec{"gzip": kgo.GzipCompression(), "snappy": kgo.SnappyCompression(), "lz4": kgo.Lz4Compression(), "zstd": kgo.ZstdCompression()}[req.Compression]
	acks := map[string]kgo.Acks{"none": kgo.NoAck(), "leader": kgo.LeaderAck()}[req.Acks]
	all := req.Acks != "none" && req.Acks != "leader"
	if all {
		acks = kgo.AllISRAcks()
	}
	opts := []kgo.Opt{kgo.ProducerBatchCompression(codec), kgo.RequiredAcks(acks)}
	if !req.Idempotence {
		opts = append(opts, kgo.DisableIdempotentWrite())
	} else if !all {
		writeErr(w, errors.New("Idempotence requires Acks: All"))
		return
	}
	if req.Partition != nil {
		rec.Partition = *req.Partition
		opts = append(opts, kgo.RecordPartitioner(kgo.ManualPartitioner()))
	}
	cl, err := d.kafkaClient(opts...)
	if err != nil {
		writeErr(w, err)
		return
	}
	defer cl.Close()
	if err := cl.ProduceSync(r.Context(), rec).FirstErr(); err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]any{"record": kafkaRow(rec, req.KeyType, req.ValueType)})
}
