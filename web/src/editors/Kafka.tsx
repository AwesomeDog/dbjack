import { Minus, Play, Plus, RefreshCw, Send, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { copyText, Grid } from "../components/Grid";
import type { Cell, Column, DataSource, TreeNode } from "../lib";
import { api, tintStyle } from "../lib";
import type { DataTab, ProducerTab, ObjName } from "../store";
import { closeDialog, confirmAsk, invalidateTree, log, openDialog, openTab, setStatus, updateTab } from "../store";
import { Button, CM, Input, Modal, Select } from "../components/ui";

// Kafka follows DataGrip's Kafka plugin: a Consumer per topic, Producer tabs, consumer group offsets.

const TYPES: [string, string][] = [["string", "String"], ["json", "JSON"], ["long", "Long"], ["double", "Double"], ["float", "Float"], ["base64", "Base64"]];
const COLUMNS: Column[] = [{ name: "Timestamp", type: "timestamp" }, { name: "Key", type: "" }, { name: "Value", type: "" }, { name: "Partition", type: "int" }, { name: "Offset", type: "bigint" }, { name: "Headers", type: "json" }];
const MAX_RECORDS = 100_000;

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const fmtTime = (ms: number) => {
  const t = new Date(ms);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${pad(t.getMilliseconds(), 3)}`;
};
const toRow = (r: Cell[]): Cell[] => [fmtTime(r[0] as number), ...r.slice(1)];
const fail = (err: unknown) => {
  log([{ kind: "error", text: (err as Error).message }]);
  setStatus("Failed — see Output");
};

/** Topic and consumer group names of a data source, for the pickers. */
function useNames(d: DataSource) {
  const [names, setNames] = useState<ObjName[]>([]);
  useEffect(() => { api<ObjName[]>("meta/names", { ds: d.id }).then(setNames, () => {}); }, [d.id]);
  return (kind: string) => names.filter((n) => n.kind === kind).map((n) => n.name);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex shrink-0 items-center gap-1.5"><span className="text-muted">{label}</span>{children}</label>;
}

export function KafkaConsumer({ tab, d }: { tab: DataTab; d: DataSource }) {
  const names = useNames(d);
  const [keyType, setKeyType] = useState("string");
  const [valueType, setValueType] = useState("string");
  const [from, setFrom] = useState("beginning");
  const [fromValue, setFromValue] = useState("");
  const [limit, setLimit] = useState("none");
  const [limitValue, setLimitValue] = useState("100");
  const [filter, setFilter] = useState("");
  const [text, setText] = useState("");
  const [partitions, setPartitions] = useState("");
  const [running, setRunning] = useState(false);
  const [info, setInfo] = useState("");
  const [count, setCount] = useState(0);
  const rows = useRef<Cell[][]>([]);
  const ac = useRef<AbortController | null>(null);
  useEffect(() => () => ac.current?.abort(), []);
  const getCell = useCallback((r: number, c: number) => rows.current[r]?.[c] ?? null, [count]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = async () => {
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    const time = { hour: Date.now() - 3600_000, today: day.getTime(), yesterday: day.getTime() - 86400_000, date: new Date(fromValue).getTime() }[from];
    const parts = partitions.split(",").map((s) => s.trim()).filter(Boolean).map(Number);
    if (parts.some((p) => !Number.isInteger(p) || p < 0)) return setInfo("Partitions: enter partition IDs separated by commas");
    const body = {
      ds: d.id, topic: tab.object, keyType, valueType,
      from: time !== undefined ? "time" : from, time, offset: Number(fromValue), group: fromValue,
      limit, count: Number(limitValue), until: new Date(limitValue).getTime(), filter: text ? filter : "", text, partitions: parts,
    };
    const ctl = new AbortController();
    ac.current?.abort();
    ac.current = ctl;
    rows.current = [];
    setCount(0);
    setRunning(true);
    setInfo("Consuming…");
    try {
      const resp = await fetch("api/kafka/consume", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal: ctl.signal });
      if (!resp.ok) throw new Error((await resp.json()).error);
      const reader = resp.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const ev = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (ev.error) throw new Error(ev.error);
          if (ev.partitions !== undefined) setInfo(`Consuming ${ev.partitions} partition(s)…`);
          if (ev.done) setInfo(`Stopped: ${ev.done}`);
          if (ev.records) {
            rows.current.push(...(ev.records as Cell[][]).map(toRow));
            setCount(rows.current.length);
            if (rows.current.length >= MAX_RECORDS) {
              setInfo(`Stopped at ${MAX_RECORDS.toLocaleString()} records`);
              ctl.abort();
            }
          }
        }
      }
    } catch (err) {
      if (!ctl.signal.aborted) {
        setInfo((err as Error).message);
        fail(err);
      }
    } finally {
      if (ac.current === ctl) setRunning(false);
    }
  };
  const stop = () => {
    ac.current?.abort();
    setRunning(false);
    setInfo("Stopped");
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-panel px-3 py-1.5">
        <span className="font-medium">{tab.object}</span>
        <Field label="Key"><Select value={keyType} onChange={(e) => setKeyType(e.target.value)}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="Value"><Select value={valueType} onChange={(e) => setValueType(e.target.value)}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="Start from">
          <Select value={from} onChange={(e) => { setFrom(e.target.value); setFromValue(""); }}>
            {[["now", "Now"], ["hour", "Last hour"], ["today", "Today"], ["yesterday", "Yesterday"], ["date", "Specific date"], ["beginning", "From the beginning"], ["offset", "Offset"], ["group", "Consumer group"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </Select>
          {from === "date" && <Input type="datetime-local" step="1" value={fromValue} onChange={(e) => setFromValue(e.target.value)} className="h-6.5 w-52" />}
          {from === "offset" && <Input type="number" min={0} value={fromValue} onChange={(e) => setFromValue(e.target.value)} placeholder="offset" className="h-6.5 w-28" />}
          {from === "group" && (<>
            <Input list={`groups-${tab.id}`} value={fromValue} onChange={(e) => setFromValue(e.target.value)} placeholder="group" className="h-6.5 w-44" />
            <datalist id={`groups-${tab.id}`}>{names("group").map((g) => <option key={g} value={g} />)}</datalist>
          </>)}
        </Field>
        <Field label="Limit">
          <Select value={limit} onChange={(e) => { setLimit(e.target.value); setLimitValue(e.target.value === "count" ? "100" : ""); }}>
            <option value="none">None</option>
            <option value="count">Record count</option>
            <option value="time">Specific date</option>
          </Select>
          {limit === "count" && <Input type="number" min={1} value={limitValue} onChange={(e) => setLimitValue(e.target.value)} className="h-6.5 w-24" />}
          {limit === "time" && <Input type="datetime-local" step="1" value={limitValue} onChange={(e) => setLimitValue(e.target.value)} className="h-6.5 w-52" />}
        </Field>
        <Field label="Filter">
          <Select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">None</option>
            <option value="key">Key</option>
            <option value="value">Value</option>
            <option value="headers">Headers</option>
          </Select>
          {filter && <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="substring" className="h-6.5 w-44" />}
        </Field>
        <Field label="Partitions"><Input value={partitions} onChange={(e) => setPartitions(e.target.value)} placeholder="all" className="h-6.5 w-24 font-mono" /></Field>
        {running
          ? <Button variant="danger" className="h-6.5 px-2" onClick={stop}><Square className="size-3.5" />Stop Consuming</Button>
          : <Button variant="primary" className="h-6.5 px-2" onClick={start}><Play className="size-3.5" />Start Consuming</Button>}
      </div>
      <div className="relative min-h-0 flex-1" style={tintStyle(d)}>
        <Grid columns={COLUMNS} rowCount={count} getCell={getCell} table={tab.object} />
      </div>
      <div className="flex h-6 shrink-0 items-center gap-2 border-t border-line bg-panel px-3 text-[12px] text-muted">
        <span>{count.toLocaleString()} record(s)</span>
        {info && <span className="truncate">· {info}</span>}
      </div>
    </div>
  );
}

export function KafkaProducer({ tab, d }: { tab: ProducerTab; d: DataSource }) {
  const names = useNames(d);
  const [keyType, setKeyType] = useState("string");
  const [key, setKey] = useState("");
  const [valueType, setValueType] = useState("json");
  const [value, setValue] = useState("{\n  \n}");
  const [headers, setHeaders] = useState<[string, string][]>([]);
  const [partition, setPartition] = useState("");
  const [compression, setCompression] = useState("none");
  const [idempotence, setIdempotence] = useState(false);
  const [acks, setAcks] = useState("leader");
  const [busy, setBusy] = useState(false);
  const [produced, setProduced] = useState<Cell[][]>([]);
  const types = [...TYPES, ["null", "Null"]];

  const produce = async () => {
    if (!tab.object) return setStatus("Producer: choose a topic");
    setBusy(true);
    try {
      const r = await api<{ record: Cell[] }>("kafka/produce", {
        ds: d.id, topic: tab.object, keyType, key, valueType, value, headers: headers.filter((h) => h[0]),
        partition: partition.trim() === "" ? null : Number(partition), compression, idempotence, acks,
      });
      setProduced((p) => [...p, toRow(r.record)]);
      setStatus(`Produced to ${tab.object} · partition ${r.record[3]} · offset ${r.record[4]}`);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  const box = (v: string, set: (v: string) => void, disabled: boolean) => (
    <textarea value={v} disabled={disabled} onChange={(e) => set(e.target.value)} spellCheck={false}
      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); produce(); } }}
      className="min-h-0 w-full flex-1 resize-none rounded-md border border-line bg-editor p-2 font-mono text-[12.5px] outline-none focus:border-accent disabled:opacity-40 dark:border-[#4e5157]" />
  );

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line bg-panel px-3">
        <Field label="Topic">
          <Input list={`topics-${tab.id}`} value={tab.object} onChange={(e) => updateTab(tab.id, { object: e.target.value })} className="h-6.5 w-64" />
          <datalist id={`topics-${tab.id}`}>{names("topic").map((t) => <option key={t} value={t} />)}</datalist>
        </Field>
        <div className="flex-1" />
        <Button variant="primary" className="h-6.5 px-2" disabled={busy || !tab.object} onClick={produce} title="Ctrl/Cmd+Enter"><Send className="size-3.5" />Produce</Button>
      </div>
      <div className="flex h-72 shrink-0 gap-3 border-b border-line bg-panel p-3">
        {([["Key", keyType, setKeyType, key, setKey], ["Value", valueType, setValueType, value, setValue]] as const).map(([label, t, setT, v, setV]) => (
          <div key={label} className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Field label={label}><Select value={t} onChange={(e) => setT(e.target.value)}>{types.map(([x, l]) => <option key={x} value={x}>{l}</option>)}</Select></Field>
            {box(v, setV, t === "null")}
          </div>
        ))}
        <div className="flex w-72 shrink-0 flex-col gap-1.5 overflow-auto">
          <div className="flex items-center gap-1"><span className="text-muted">Headers</span><div className="flex-1" /><button title="Add Header" onClick={() => setHeaders((h) => [...h, ["", ""]])} className="rounded p-0.5 hover:bg-hover"><Plus className="size-3.5" /></button></div>
          {headers.map(([k, v], i) => (
            <div key={i} className="flex items-center gap-1">
              <Input value={k} placeholder="key" onChange={(e) => setHeaders((h) => h.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))} className="h-6.5" />
              <Input value={v} placeholder="value" onChange={(e) => setHeaders((h) => h.map((x, j) => (j === i ? [x[0], e.target.value] : x)))} className="h-6.5" />
              <button title="Remove Header" onClick={() => setHeaders((h) => h.filter((_, j) => j !== i))} className="rounded p-0.5 hover:bg-hover"><Minus className="size-3.5" /></button>
            </div>
          ))}
          <div className="mt-2 text-muted">Options</div>
          <div className="grid grid-cols-[90px_1fr] items-center gap-x-2 gap-y-1.5">
            <span>Partition</span><Input type="number" min={0} value={partition} onChange={(e) => setPartition(e.target.value)} placeholder="by key hash" className="h-6.5" />
            <span>Compression</span>
            <Select value={compression} onChange={(e) => setCompression(e.target.value)}>{[["none", "None"], ["gzip", "Gzip"], ["snappy", "Snappy"], ["lz4", "Lz4"], ["zstd", "Zstd"]].map(([x, l]) => <option key={x} value={x}>{l}</option>)}</Select>
            <span>Idempotence</span><input type="checkbox" checked={idempotence} onChange={(e) => { setIdempotence(e.target.checked); if (e.target.checked) setAcks("all"); }} className="justify-self-start" />
            <span>Acks</span>
            <Select value={acks} onChange={(e) => { setAcks(e.target.value); if (e.target.value !== "all") setIdempotence(false); }}>{[["none", "None"], ["leader", "Leader"], ["all", "All"]].map(([x, l]) => <option key={x} value={x}>{l}</option>)}</Select>
          </div>
        </div>
      </div>
      <div className="relative min-h-0 flex-1" style={tintStyle(d)}>
        <Grid columns={COLUMNS} rowCount={produced.length} getCell={(r, c) => produced[r]?.[c] ?? null} table={tab.object} />
      </div>
    </div>
  );
}

const GROUP_COLUMNS: Column[] = [{ name: "Topic", type: "" }, { name: "Partition", type: "int" }, { name: "Committed offset", type: "bigint" }, { name: "End offset", type: "bigint" }, { name: "Lag", type: "bigint" }, { name: "Client ID", type: "" }, { name: "Host", type: "" }];

export function KafkaGroup({ tab, d }: { tab: DataTab; d: DataSource }) {
  const [g, setG] = useState<{ state: string; protocol: string; members: number; rows: Cell[][] } | null>(null);
  const [error, setError] = useState("");
  const load = () => api<NonNullable<typeof g>>("kafka/group", { ds: d.id, op: "describe", group: tab.object }).then((r) => { setG(r); setError(""); }, (e) => setError(e.message));
  useEffect(() => { load(); }, [tab.object]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <div className="p-6 text-danger">{error}</div>;
  if (!g) return <div className="p-6 text-muted">Loading…</div>;
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line bg-panel px-3">
        <span className="font-medium">{tab.object}</span>
        {([["State", g.state], ["Protocol", g.protocol || "—"], ["Members", g.members]] as const).map(([l, v]) => <span key={l} className="text-[12px]"><span className="text-muted">{l} </span>{v}</span>)}
        <span className="text-[12px]"><span className="text-muted">Total lag </span>{g.rows.reduce((s, r) => s + Math.max(0, Number(r[4])), 0).toLocaleString()}</span>
        <div className="flex-1" />
        <Button variant="ghost" className="h-6.5 px-2" onClick={load}><RefreshCw className="size-3.5" />Refresh</Button>
      </div>
      <div className="relative min-h-0 flex-1" style={tintStyle(d)}>
        <Grid columns={GROUP_COLUMNS} rowCount={g.rows.length} getCell={(r, c) => g.rows[r]?.[c] ?? null} table={tab.object} />
      </div>
    </div>
  );
}

export function CreateTopicDialog({ ds }: { ds: string }) {
  const [name, setName] = useState("");
  const [partitions, setPartitions] = useState("");
  const [rf, setRf] = useState("");
  const ok = async () => {
    if (await kafkaOp("topic", { ds, op: "create", topic: name.trim(), partitions: Number(partitions || -1), replicationFactor: Number(rf || -1) })) closeDialog();
  };
  return (
    <Modal open onClose={closeDialog} width={420} title="New Topic" footer={<><Button onClick={closeDialog}>Cancel</Button><Button variant="primary" disabled={!name.trim()} onClick={ok}>OK</Button></>}>
      <div className="grid grid-cols-[140px_1fr] items-center gap-x-4 gap-y-3">
        <span className="text-muted">Name</span><Input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && name.trim() && ok()} />
        <span className="text-muted">Partitions</span><Input type="number" min={1} value={partitions} onChange={(e) => setPartitions(e.target.value)} placeholder="broker default" />
        <span className="text-muted">Replication factor</span><Input type="number" min={1} value={rf} onChange={(e) => setRf(e.target.value)} placeholder="broker default" />
      </div>
    </Modal>
  );
}

async function kafkaOp(path: "topic" | "group", body: { ds: string; op: string; [k: string]: unknown }) {
  try {
    const r = await api<{ message: string }>(`kafka/${path}`, body);
    log([{ kind: "info", text: r.message }]);
    setStatus(r.message);
    invalidateTree(body.ds);
    return true;
  } catch (err) {
    fail(err);
    return false;
  }
}

/** Database Explorer context menu of a Kafka data source and its nodes. */
export function KafkaMenu({ n, d, onRefresh }: { n: TreeNode; d: DataSource; onRefresh: () => void }) {
  const o = n.object ?? "";
  const producer = <CM.Item key="prod" onSelect={() => openTab({ kind: "producer", ds: d.id, ns: [], object: o })}>Create Producer</CM.Item>;
  const newTopic = <CM.Item key="topic" onSelect={() => openDialog({ kind: "kafkaTopic", ds: d.id })}>New Topic…</CM.Item>;
  return (
    <CM.Content>
      {n.kind === "datasource" && (<>{newTopic}{producer}<CM.Sep /></>)}
      {n.kind === "folder" && n.name === "topics" && newTopic}
      {n.kind === "topic" && (<>
        <CM.Item shortcut="F4" onSelect={() => openTab({ kind: "data", ds: d.id, ns: [], object: o, objectKind: "topic" })}>Create Consumer</CM.Item>
        {producer}
        <CM.Item onSelect={() => openTab({ kind: "ddl", ds: d.id, ns: [], object: o, objectKind: "topic" })}>Go to DDL</CM.Item>
      </>)}
      {n.kind === "group" && <CM.Item shortcut="F4" onSelect={() => openTab({ kind: "data", ds: d.id, ns: [], object: o, objectKind: "group" })}>Show Offsets</CM.Item>}
      {o && <CM.Item onSelect={() => copyText(o, `reference ${o}`)}>Copy Reference</CM.Item>}
      {n.kind === "topic" && (<>
        <CM.Sep />
        <CM.Item onSelect={async () => { if (await confirmAsk(`Clear topic ${o}?\nAll its records are deleted.`, "Clear")) kafkaOp("topic", { ds: d.id, op: "clear", topic: o }); }}>Clear Topic</CM.Item>
        <CM.Item danger onSelect={async () => { if (await confirmAsk(`Delete topic ${o}?`, "Delete")) kafkaOp("topic", { ds: d.id, op: "delete", topic: o }); }}>Delete Topic</CM.Item>
      </>)}
      {n.kind === "group" && (<>
        <CM.Sep />
        <CM.Item danger onSelect={async () => { if (await confirmAsk(`Delete consumer group ${o}?`, "Delete")) kafkaOp("group", { ds: d.id, op: "delete", group: o }); }}>Delete Consumer Group</CM.Item>
      </>)}
      {n.kind === "datasource" && <CM.Item onSelect={() => openDialog({ kind: "datasources", ds: d.id })}>Properties</CM.Item>}
      <CM.Item onSelect={onRefresh}>Refresh</CM.Item>
    </CM.Content>
  );
}
