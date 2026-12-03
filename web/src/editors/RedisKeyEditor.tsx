import { javascript } from "@codemirror/lang-javascript";
import CodeMirror from "@uiw/react-codemirror";
import { Minus, Plus, RefreshCw, Send, Undo2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { EMPTY_PENDING, pendingCount, type Pending } from "./editing";
import { Grid } from "../components/Grid";
import type { Cell, Column, DataSource } from "../lib";
import { api, cellText, tintStyle } from "../lib";
import type { DataTab } from "../store";
import { closeTab, confirmAsk, log, openTab, scanRedis, setStatus, useStore } from "../store";
import { Button, CM, IconButton, Input, Modal } from "../components/ui";

interface RedisKeyResp {
  type: string;
  ttl: number;
  length: number;
  encoding?: string;
  memory?: number;
  value?: string;
  truncated?: boolean;
  members?: Cell[][];
  cursor?: string;
}

export function RedisKeyEditor({ tab, d }: { tab: DataTab; d: DataSource }) {
  const theme = useStore((s) => s.settings.theme);
  const db = Number(tab.ns[0] || 0);
  const [info, setInfo] = useState<RedisKeyResp | null>(null);
  const [members, setMembers] = useState<Cell[][]>([]);
  const [cursor, setCursor] = useState("0");
  const [error, setError] = useState("");
  const [match, setMatch] = useState(tab.filter || "*");
  const [pending, setPending] = useState<Pending>(EMPTY_PENDING);
  const [text, setText] = useState("");
  const [prompt, setPrompt] = useState<{ title: string; value: string; apply: (v: string) => void } | null>(null);
  const [selRows, setSelRows] = useState<number[]>([]);
  const [reload, setReload] = useState(0);

  const load = async (more = false, full = false) => {
    try {
      const r = await api<RedisKeyResp>("redis/key", { ds: d.id, db, key: tab.object, cursor: more ? cursor : "0", match, count: 500, full });
      setInfo(r);
      setError("");
      if (r.type === "string") setText(r.value ?? "");
      setMembers((m) => (more ? [...m, ...(r.members ?? [])] : r.members ?? []));
      setCursor(r.cursor ?? "0");
      if (!more) setPending(EMPTY_PENDING);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  useEffect(() => { load(); }, [tab.object, db, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const submitOps = async (ops: object[], after?: () => void) => {
    try {
      const r = await api<{ statements: string[] }>("redis/submit", { ds: d.id, db, key: tab.object, ops });
      log(r.statements.map((s) => ({ kind: "stmt" as const, text: `db${db}> ${s}` })));
      setStatus(`${r.statements.length} command(s) applied to ${tab.object}`);
      after ? after() : setReload((x) => x + 1);
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
      setStatus("Failed — see Output");
    }
  };
  if (error) return <div className="p-6 text-danger">{error}</div>;
  if (!info) return <div className="p-6 text-muted">Loading…</div>;

  const t = info.type;
  const columns: Column[] = t === "hash" ? [{ name: "field", type: "" }, { name: "value", type: "" }]
    : t === "zset" ? [{ name: "member", type: "" }, { name: "score", type: "double" }]
    : t === "list" ? [{ name: "index", type: "int" }, { name: "value", type: "" }]
    : t === "set" ? [{ name: "member", type: "" }]
    : [{ name: "id", type: "" }, { name: "fields", type: "" }];
  const all = [...members, ...pending.added];
  const getCell = (r: number, c: number) => pending.edits[`${r}:${c}`] ?? all[r]?.[c] ?? null;
  const changes = pendingCount(pending);
  const str = (v: Cell) => (v === null ? "" : typeof v === "object" ? cellText(v) : String(v));

  const buildOps = () => {
    const ops: object[] = [];
    const byRow: Record<number, true> = {};
    Object.keys(pending.edits).forEach((k) => (byRow[Number(k.split(":")[0])] = true));
    for (const r of Object.keys(byRow).map(Number)) {
      if (pending.deleted.includes(r) || r >= members.length) continue;
      const orig = members[r];
      if (t === "hash") ops.push({ op: "hset", old: str(orig[0]), field: str(getCell(r, 0)), value: str(getCell(r, 1)) });
      if (t === "list") ops.push({ op: "lset", index: Number(orig[0]), old: str(orig[1]), value: str(getCell(r, 1)) });
      if (t === "set") ops.push({ op: "sadd", old: str(orig[0]), value: str(getCell(r, 0)) });
      if (t === "zset") ops.push({ op: "zadd", old: str(orig[0]), value: str(getCell(r, 0)), score: Number(getCell(r, 1)) });
    }
    pending.added.forEach((_, i) => {
      const r = members.length + i;
      if (pending.deleted.includes(r)) return;
      if (t === "hash") ops.push({ op: "hset", field: str(getCell(r, 0)), value: str(getCell(r, 1)) });
      if (t === "list") ops.push({ op: "rpush", value: str(getCell(r, 1)) });
      if (t === "set") ops.push({ op: "sadd", value: str(getCell(r, 0)) });
      if (t === "zset") ops.push({ op: "zadd", value: str(getCell(r, 0)), score: Number(getCell(r, 1)) || 0 });
      if (t === "stream") {
        let fields: string[][] = [];
        try {
          const obj: unknown = JSON.parse(str(getCell(r, 1)) || "{}");
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("not an object");
          fields = Object.entries(obj).map(([k, v]) => [k, String(v)]);
        } catch {
          throw new Error('Stream fields must be a JSON object, e.g. {"field":"value"}');
        }
        ops.push({ op: "xadd", fields });
      }
    });
    for (const r of [...pending.deleted].sort((a, b) => b - a)) {
      if (r >= members.length) continue;
      const orig = members[r];
      if (t === "hash") ops.push({ op: "hdel", field: str(orig[0]) });
      if (t === "list") ops.push({ op: "lrem", index: Number(orig[0]), old: str(orig[1]) });
      if (t === "set") ops.push({ op: "srem", value: str(orig[0]) });
      if (t === "zset") ops.push({ op: "zrem", value: str(orig[0]) });
      if (t === "stream") ops.push({ op: "xdel", value: str(orig[0]) });
    }
    return ops;
  };

  const header: [string, ReactNode][] = [["Type", t], ["TTL", info.ttl < 0 ? "no expiry" : `${info.ttl}s`], ["Length", info.length?.toLocaleString()], ...(info.encoding ? [["Encoding", info.encoding] as [string, ReactNode]] : []), ...(info.memory ? [["Memory", `${info.memory} B`] as [string, ReactNode]] : [])];
  const scanCmd = { hash: "HSCAN", set: "SSCAN", zset: "ZSCAN", list: "LRANGE", stream: "XRANGE", string: "GET" }[t] ?? "";

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line bg-panel px-3">
        <span className="truncate font-mono font-medium">{tab.object}</span>
        {header.map(([l, v]) => <span key={l} className="shrink-0 text-[12px]"><span className="text-muted">{l} </span>{v}</span>)}
        <div className="flex-1" />
        <IconButton title="Reload" onClick={() => setReload((x) => x + 1)}><RefreshCw /></IconButton>
        <Button variant="ghost" className="h-6.5 px-2" onClick={() => setPrompt({ title: "TTL in seconds (-1 = no expiry)", value: String(info.ttl), apply: (v) => submitOps([{ op: "expire", ttl: Number(v) }]) })}>TTL…</Button>
        <Button variant="ghost" className="h-6.5 px-2" onClick={() => setPrompt({ title: "New key name", value: tab.object, apply: (v) => submitOps([{ op: "rename", to: v }], () => { closeTab(tab.id); scanRedis(d.id, String(db), true); openTab({ kind: "data", ds: d.id, ns: tab.ns, object: v, objectKind: "rediskey" }); }) })}>Rename…</Button>
        <Button variant="ghost" className="h-6.5 px-2 text-danger" onClick={async () => { if (await confirmAsk(`Delete key ${tab.object}?`, "Delete")) submitOps([{ op: "del" }], () => { closeTab(tab.id); scanRedis(d.id, String(db), true); }); }}>Delete</Button>
      </div>
      {t !== "string" && (
        <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line bg-panel px-2">
          {(t === "hash" || t === "set" || t === "zset") && (
            <div className="flex w-72 items-center gap-1.5 font-mono text-[12.5px]">
              <span className="text-kw">MATCH</span>
              <input value={match} onChange={(e) => setMatch(e.target.value || "*")} onKeyDown={(e) => e.key === "Enter" && load()} className="h-6 flex-1 rounded bg-transparent px-1 outline-none focus:bg-editor" />
            </div>
          )}
          <IconButton title="Add Member" onClick={() => setPending((p) => ({ ...p, added: [...p.added, columns.map((c) => (c.name === "index" || c.name === "id" ? "(new)" : c.name === "score" ? 0 : c.name === "fields" ? '{"field":"value"}' : ""))] }))}><Plus /></IconButton>
          <IconButton title="Delete Selected" disabled={!selRows.length} onClick={() => setPending((p) => ({ ...p, deleted: [...new Set([...p.deleted, ...selRows])] }))}><Minus /></IconButton>
          <IconButton title="Revert" disabled={!changes} onClick={() => setPending(EMPTY_PENDING)}><Undo2 /></IconButton>
          <Button variant={changes ? "primary" : "ghost"} disabled={!changes} className="h-6.5 px-2" onClick={() => { try { submitOps(buildOps()); } catch (err) { log([{ kind: "error", text: (err as Error).message }]); setStatus("Failed — see Output"); } }}>
            <Send className="size-3.5" />Submit{changes ? ` (${changes})` : ""}
          </Button>
          <span className="ml-auto text-[12px] text-muted">{members.length.toLocaleString()} of {info.length?.toLocaleString()} loaded via {scanCmd}</span>
          <Button variant="ghost" className="h-6.5 px-2" disabled={cursor === "0"} onClick={() => load(true)}>Load More</Button>
        </div>
      )}
      <div className="relative min-h-0 flex-1" style={tintStyle(d)}>
        {t === "string" ? (
          <div className="flex h-full flex-col">
            <div className="relative min-h-0 flex-1">
              <CodeMirror value={text} onChange={setText} readOnly={info.truncated} height="100%" className="absolute inset-0" theme={theme === "darcula" ? "dark" : "light"} extensions={/^\s*[[{]/.test(text) ? [javascript()] : []} basicSetup={{ foldGutter: false, searchKeymap: false }} />
            </div>
            <div className="flex shrink-0 items-center gap-2 border-t border-line bg-panel p-2">
              <span className="text-[12px] text-muted">{info.truncated ? "Large value: showing the first 64 KB" : text !== info.value ? "Modified" : "Unchanged"}</span>
              {info.truncated && <Button onClick={() => load(false, true)}>Load Full Value</Button>}
              <div className="flex-1" />
              <Button onClick={() => setText(info.value ?? "")} disabled={text === info.value}>Revert</Button>
              <Button variant="primary" disabled={text === info.value || info.truncated} onClick={() => submitOps([{ op: "set", value: text }])}>Submit</Button>
            </div>
          </div>
        ) : (
          <Grid
            columns={columns}
            rowCount={all.length}
            getCell={getCell}
            rowStatus={(r) => (pending.deleted.includes(r) ? "deleted" : r >= members.length ? "added" : undefined)}
            isModified={(r, c) => `${r}:${c}` in pending.edits}
            onEdit={t === "stream" ? undefined : (r, c, v) => { if (t === "list" && c === 0) return; setPending((p) => ({ ...p, edits: { ...p.edits, [`${r}:${c}`]: v } })); }}
            onSelectionChange={setSelRows}
            menu={(_, __, sel) => <><CM.Sep /><CM.Item danger onSelect={() => setPending((p) => ({ ...p, deleted: [...new Set([...p.deleted, ...sel.rows])] }))}>Remove {sel.rows.length > 1 ? `${sel.rows.length} Members` : "Member"}</CM.Item></>}
          />
        )}
      </div>
      {prompt && (
        <Modal open width={420} title={prompt.title} onClose={() => setPrompt(null)} footer={<><Button onClick={() => setPrompt(null)}>Cancel</Button><Button variant="primary" onClick={() => { prompt.apply(prompt.value); setPrompt(null); }}>Apply</Button></>}>
          <Input autoFocus value={prompt.value} onChange={(e) => setPrompt({ ...prompt, value: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") { prompt.apply(prompt.value); setPrompt(null); } }} className="font-mono" />
        </Modal>
      )}
    </div>
  );
}