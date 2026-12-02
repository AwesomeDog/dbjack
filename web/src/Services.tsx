import { Ban, FileDown, Pin, Send, Undo2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { jumpToLine } from "./editors/Console";
import { buildChanges, EMPTY_PENDING, flattenDocs, pendingCount, type Pending } from "./editors/editing";
import { Grid, JsonTree } from "./components/Grid";
import type { Cell, Column } from "./lib";
import { api, cellText, cn, isObj } from "./lib";
import type { ResultTab } from "./store";
import { confirmAsk, log, openDialog, sessionOf, setStatus, useStore } from "./store";
import { Button, CM, IconButton, Input } from "./components/ui";
import { ToolWindowTitles } from "./Terminal";

export function Services() {
  const activeId = useStore((s) => s.activeId);
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeId));
  const results = useStore((s) => (activeId ? s.results[activeId] : undefined)) ?? [];
  const current = useStore((s) => (activeId ? s.servicesTab[activeId] : undefined)) ?? "output";
  const shown = results.find((r) => r.id === current);
  const select = (id: string) => activeId && useStore.setState((s) => ({ servicesTab: { ...s.servicesTab, [activeId]: id } }));
  const patchResult = (id: string, patch: Partial<ResultTab>) =>
    activeId && useStore.setState((s) => ({ results: { ...s.results, [activeId]: (s.results[activeId] ?? []).map((r) => (r.id === id ? { ...r, ...patch } : r)) } }));
  const closeResult = (id: string) =>
    activeId && useStore.setState((s) => ({ results: { ...s.results, [activeId]: (s.results[activeId] ?? []).filter((r) => r.id !== id) }, servicesTab: { ...s.servicesTab, [activeId]: "output" } }));

  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-2">
        <ToolWindowTitles current="services" />
        <TabButton active={!shown} onClick={() => select("output")}>Output</TabButton>
        {tab?.kind === "console" && results.map((r, i) => (
          <TabButton key={r.id} active={shown?.id === r.id} onClick={() => select(r.id)}>
            {r.pinned && <Pin className="size-3 text-accent" />}
            <span className="max-w-44 truncate" title={r.statement}>{results.length > 1 ? `${i + 1}: ` : ""}{r.title}</span>
            <X className="size-3 opacity-50 hover:opacity-100" onClick={(e) => { e.stopPropagation(); closeResult(r.id); }} />
          </TabButton>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {shown && tab ? <ResultView key={shown.id} r={shown} tabId={tab.id} ds={tab.ds} onPatch={(p) => patchResult(shown.id, p)} /> : <OutputView />}
      </div>
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className={cn("flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2", active ? "bg-selected" : "hover:bg-hover")}>
      {children}
    </button>
  );
}

function OutputView() {
  const output = useStore((s) => s.output);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollTo(0, ref.current.scrollHeight); }, [output]);
  return (
    <div className="relative h-full">
      <div ref={ref} className="h-full overflow-auto bg-editor px-3 py-2 font-mono text-[12.5px] leading-5 select-text">
        {!output.length && <div className="font-sans text-muted">Execution output, row counts, timings, warnings and errors appear here.</div>}
        {output.map((l, i) => (
          <div
            key={i}
            onDoubleClick={() => l.tab && l.line && jumpToLine(l.tab, l.line)}
            title={l.tab && l.line ? "Double-click to go to the line" : undefined}
            className={cn("whitespace-pre-wrap", l.kind === "error" && "text-danger", l.kind === "warn" && "text-[#c9a227]", l.kind === "info" && "text-muted", l.tab && l.line && "cursor-pointer")}
          >
            <span className="mr-2 text-muted/70">[{l.time}]</span>
            {l.text}
          </div>
        ))}
      </div>
      <IconButton title="Clear All" className="absolute top-1 right-3" onClick={() => useStore.setState({ output: [] })}><Ban /></IconButton>
    </div>
  );
}

// ---------- Redis replies ----------

const STATUS = new Set(["OK", "PONG", "QUEUED"]);

export function respText(v: unknown, indent = ""): string {
  if (v === null || v === undefined) return "(nil)";
  if (typeof v === "number") return `(integer) ${v}`;
  if (typeof v === "boolean") return v ? "(true)" : "(false)";
  if (typeof v === "string") return STATUS.has(v) ? v : JSON.stringify(v);
  if (Array.isArray(v)) {
    if (!v.length) return "(empty array)";
    const w = String(v.length).length;
    return v.map((x, i) => `${i ? indent : ""}${String(i + 1).padStart(w)}) ${respText(x, indent + " ".repeat(w + 2))}`).join("\n");
  }
  if (isObj(v)) {
    if ("$double" in v) return `(double) ${v.$double}`;
    if ("$err" in v) return `(error) ${v.$err}`;
    if ("$map" in v) {
      const pairs = v.$map as unknown[][];
      if (!pairs.length) return "(empty hash)";
      const w = String(pairs.length).length;
      return pairs.map(([k, x], i) => `${i ? indent : ""}${String(i + 1).padStart(w)}# ${respText(k)} => ${respText(x, indent + " ".repeat(w + 2))}`).join("\n");
    }
  }
  return JSON.stringify(v);
}

function respPlain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(respPlain);
  if (isObj(v)) {
    if ("$double" in v) return v.$double;
    if ("$err" in v) return `(error) ${v.$err}`;
    if ("$map" in v) return Object.fromEntries((v.$map as unknown[][]).map(([k, x]) => [typeof k === "string" ? k : JSON.stringify(k), respPlain(x)]));
  }
  return v;
}

function replyTable(v: unknown): { columns: Column[]; rows: Cell[][] } {
  if (isObj(v) && "$map" in v) return { columns: [{ name: "key", type: "" }, { name: "value", type: "" }], rows: (v.$map as unknown[][]).map(([k, x]) => [respScalar(k), respScalar(x)]) };
  if (Array.isArray(v)) return { columns: [{ name: "#", type: "int" }, { name: "value", type: "" }], rows: v.map((x, i) => [i + 1, respScalar(x)]) };
  return { columns: [{ name: "value", type: "" }], rows: [[respScalar(v)]] };
}

function respScalar(v: unknown): Cell {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return respText(v);
}

// ---------- results ----------

function ResultView({ r, tabId, ds, onPatch }: { r: ResultTab; tabId: string; ds: string; onPatch: (p: Partial<ResultTab>) => void }) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ col: string; dir: "asc" | "desc" } | null>(null);
  const [pending, setPending] = useState<Pending>(EMPTY_PENDING);
  const [fetching, setFetching] = useState(false);
  const pageSize = useStore((s) => s.settings.pageSize);
  const tabTx = useStore((s) => { const t = s.tabs.find((x) => x.id === tabId); return t?.kind === "console" ? t.tx : "auto"; });
  const session = sessionOf(tabId);

  const base = useMemo(() => {
    if (r.columns?.length) return { columns: r.columns, rows: r.rows ?? [] };
    if (r.docs) return flattenDocs(r.docs);
    if (r.hasReply) return replyTable(r.reply);
    return { columns: [], rows: [] };
  }, [r]);
  const hasGrid = base.columns.length > 0;
  const views = [hasGrid && "table", "tree", "text"].filter(Boolean) as ResultTab["view"][];
  const editable = !!r.edit && !filter && !sort && !!r.columns?.length;

  // Local filter and sort keep indexes into base rows.
  const order = useMemo(() => {
    let idx = base.rows.map((_, i) => i);
    if (filter) {
      const q = filter.toLowerCase();
      idx = idx.filter((i) => base.rows[i].some((v) => cellText(v).toLowerCase().includes(q)));
    }
    if (sort) {
      const ci = base.columns.findIndex((c) => c.name === sort.col);
      const dir = sort.dir === "asc" ? 1 : -1;
      const val = (i: number) => base.rows[i][ci];
      idx.sort((a, b) => {
        const x = val(a), y = val(b);
        if (x === y) return 0;
        if (x === null || x === undefined) return 1;
        if (y === null || y === undefined) return -1;
        return (typeof x === "number" && typeof y === "number" ? x - y : cellText(x).localeCompare(cellText(y))) * dir;
      });
    }
    return idx;
  }, [base, filter, sort]);

  const text = useMemo(() => {
    if (r.hasReply) return respText(r.reply);
    if (r.docs) return r.docs.map((d) => JSON.stringify(d, null, 2)).join("\n");
    if (r.explain && r.columns?.length === 1 && r.rows?.length === 1) {
      const v = r.rows[0][0];
      try { return JSON.stringify(JSON.parse(String(v)), null, 2); } catch { return String(v); }
    }
    return [base.columns.map((c) => c.name).join("\t"), ...order.slice(0, 5000).map((i) => base.rows[i].map(cellText).join("\t"))].join("\n");
  }, [r, base, order]);
  const treeData = r.hasReply ? respPlain(r.reply) : r.docs ?? order.slice(0, 500).map((i) => Object.fromEntries(base.columns.map((c, ci) => [c.name, base.rows[i][ci]])));

  const fetchMore = async (all: boolean) => {
    if (all && !(await confirmAsk("Fetching all rows loads the complete result into the browser.\n\nFor large results use Execute to File instead, which streams to a file.", "Fetch All"))) return;
    if (pendingCount(pending)) {
      if (!(await confirmAsk("Re-running the query replaces the rows in this grid and discards pending edits. Continue?", "Re-run"))) return;
      setPending(EMPTY_PENDING);
    }
    setFetching(true);
    try {
      const count = r.docs ? r.docs.length : r.rows?.length ?? 0;
      // Fetch re-executes the query: take one consistent snapshot from row 0 instead of
      // appending rows of a different execution to what is already shown.
      const more = await api<ResultTab>("fetch", { session, ds, ns: r.ns, statement: r.statement, offset: 0, limit: all ? -1 : count + pageSize });
      if (more.error) throw new Error(more.error);
      if (r.docs) onPatch({ docs: more.docs ?? [], hasMore: !!more.hasMore });
      else onPatch({ columns: more.columns ?? r.columns, rows: more.rows ?? [], hasMore: !!more.hasMore, edit: more.edit });
      setStatus("Query re-run — grid replaced");
    } catch (err) {
      setStatus((err as Error).message);
    }
    setFetching(false);
  };

  const submit = async (opts: { preview?: boolean; commit?: boolean } = {}) => {
    if (!r.edit || !r.columns) return;
    const c = buildChanges(r.columns, r.edit.key, r.rows ?? [], pending);
    try {
      const res = await api<{ statements: string[]; txOpen: boolean }>("data/submit", { session, ds, ns: r.edit.ns, object: r.edit.object, tx: tabTx, ...c, preview: !!opts.preview, commit: !!opts.commit });
      if (opts.preview) {
        openDialog({ kind: "statement", title: "Preview Pending Changes", ds, ns: r.edit.ns, sql: res.statements.join("\n"), readOnly: true, note: "Review only — Submit runs these changes in the grid. Copy / Open in Console to run or edit them separately." });
        return;
      }
      log(res.statements.map((s) => ({ kind: "stmt" as const, text: `${r.edit!.ns.join(".")}> ${s}` })));
      setPending(EMPTY_PENDING);
      useStore.setState((s) => ({ txOpen: { ...s.txOpen, [tabId]: res.txOpen } }));
      // Re-read the real rows: local edits can differ from what the database stored.
      let fresh: ResultTab | null = null;
      try {
        fresh = await api<ResultTab>("fetch", { session, ds, ns: r.ns, statement: r.statement, offset: 0, limit: r.rows?.length || pageSize });
        if (fresh.error) throw new Error(fresh.error);
      } catch (err) {
        fresh = null;
        log([{ kind: "error", text: `Refresh after submit failed: ${(err as Error).message}` }]);
      }
      if (fresh) {
        onPatch({ columns: fresh.columns ?? r.columns, rows: fresh.rows ?? [], hasMore: !!fresh.hasMore, edit: fresh.edit });
        setStatus(`${res.statements.length} change(s) submitted`);
      } else {
        onPatch({ edit: undefined });
        setStatus("Submitted — re-run the query to see current values");
      }
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
      setStatus("Submit failed — see Output");
    }
  };
  const changes = pendingCount(pending);
  const count = r.docs ? r.docs.length : r.rows?.length ?? 0;
  // Grid row → index into base rows (added rows follow the base rows).
  const baseIdx = (i: number) => order[i] ?? base.rows.length + i - order.length;
  const cell = (i: number, c: number): Cell => (i >= order.length ? pending.edits[`${baseIdx(i)}:${c}`] ?? pending.added[i - order.length][c] : pending.edits[`${order[i]}:${c}`] ?? base.rows[order[i]][c] ?? null);
  const isKey = (col: Column) => !!r.edit?.key.includes(col.name);
  const addRow = (from?: number) => setPending((p) => ({ ...p, added: [...p.added, base.columns.map((col, c) => (isKey(col) || (from === undefined && col.default) ? { $default: true } : from === undefined ? null : cell(from, c)))] }));
  const revertRows = (rows: number[]) => {
    const idx = rows.map(baseIdx);
    setPending((p) => ({
      edits: Object.fromEntries(Object.entries(p.edits).filter(([k]) => !idx.includes(Number(k.split(":")[0])))),
      added: p.added.filter((_, i) => !idx.includes(base.rows.length + i)),
      deleted: p.deleted.filter((x) => !idx.includes(x)),
    }));
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line px-2">
        <div className="flex rounded-md border border-line p-0.5">
          {views.map((v) => <button key={v} onClick={() => onPatch({ view: v })} className={cn("rounded px-2 text-[12px] capitalize", r.view === v && "bg-selected")}>{v}</button>)}
        </div>
        {r.view === "table" && hasGrid && <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Local filter" className="ml-1 h-6 w-44" />}
        {!r.hasReply && (
          <span className="ml-2 text-[12px] text-muted">
            {count.toLocaleString()}{r.hasMore ? "+" : ""} {r.docs ? "documents" : "rows"}{filter ? ` · ${order.length.toLocaleString()} shown` : ""} · {r.ms} ms
          </span>
        )}
        {r.hasMore && !r.explain && (
          <>
            <button disabled={fetching} title="Re-runs the query and replaces the rows shown; shown data may change" className="text-[12px] text-accent hover:underline" onClick={() => fetchMore(false)}>Re-run &amp; fetch more</button>
            <button disabled={fetching} title="Re-runs the query and loads the complete result" className="text-[12px] text-accent hover:underline" onClick={() => fetchMore(true)}>Re-run &amp; fetch all</button>
          </>
        )}
        {editable && (
          <>
            <IconButton title="Revert All" disabled={!changes} onClick={() => setPending(EMPTY_PENDING)}><Undo2 /></IconButton>
            <Button variant={changes ? "primary" : "ghost"} disabled={!changes} className="h-6 px-2" onClick={() => submit()}><Send className="size-3.5" />Submit{changes ? ` (${changes})` : ""}</Button>
            {tabTx === "manual" && <Button variant="ghost" disabled={!changes} className="h-6 px-2" onClick={() => submit({ commit: true })}>Submit and Commit</Button>}
            <Button variant="ghost" disabled={!changes} className="h-6 px-2" onClick={() => submit({ preview: true })}>Preview</Button>
            <span className="text-[11px] text-muted">editable: {r.edit!.object}</span>
          </>
        )}
        <div className="flex-1" />
        <span className="max-w-96 truncate font-mono text-[11.5px] text-muted" title={r.statement}>{r.statement}</span>
        <IconButton title={r.pinned ? "Unpin Tab" : "Pin Tab"} active={r.pinned} onClick={() => onPatch({ pinned: !r.pinned })}><Pin /></IconButton>
        {(r.columns?.length || r.docs) && r.refetchable !== false && !r.explain && (
          <IconButton title="Export Data (complete result)" onClick={() => openDialog({ kind: "export", ds, ns: r.ns, objects: [], query: r.statement, session, table: r.edit?.object, title: "Export Result" })}><FileDown /></IconButton>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {r.view === "table" && hasGrid && (
          <Grid
            columns={base.columns}
            rowCount={order.length + (editable ? pending.added.length : 0)}
            getCell={cell}
            table={r.edit?.object ?? "my_table"}
            sort={sort}
            onSort={(col) => setSort((s) => (s?.col !== col ? { col, dir: "asc" } : s.dir === "asc" ? { col, dir: "desc" } : null))}
            rowStatus={editable ? (i) => (pending.deleted.includes(baseIdx(i)) ? "deleted" : i >= order.length ? "added" : undefined) : undefined}
            isModified={editable ? (i, c) => `${baseIdx(i)}:${c}` in pending.edits : undefined}
            onEdit={editable ? (i, c, v) => setPending((p) => ({ ...p, edits: { ...p.edits, [`${baseIdx(i)}:${c}`]: v } })) : undefined}
            menu={editable ? (i, _c, sel) => (
              <>
                <CM.Sep />
                <CM.Item onSelect={() => addRow()}>Add Row</CM.Item>
                <CM.Item onSelect={() => addRow(i)}>Clone Row</CM.Item>
                <CM.Item danger onSelect={() => setPending((p) => ({ ...p, deleted: [...new Set([...p.deleted, ...sel.rows.map(baseIdx)])] }))}>Delete {sel.rows.length > 1 ? `${sel.rows.length} Rows` : "Row"}</CM.Item>
                <CM.Item onSelect={() => revertRows(sel.rows)} disabled={!changes}>Revert Selected</CM.Item>
              </>
            ) : undefined}
          />
        )}
        {r.view === "tree" && (
          <div className="h-full overflow-auto bg-editor p-2">
            {Array.isArray(treeData) ? treeData.map((d, i) => <JsonTree key={i} name={String(i + 1)} value={d} depth={1} />) : <JsonTree value={treeData} />}
          </div>
        )}
        {r.view === "text" && <pre className="h-full overflow-auto bg-editor p-3 font-mono text-[12.5px] whitespace-pre-wrap select-text">{text}</pre>}
      </div>
    </div>
  );
}