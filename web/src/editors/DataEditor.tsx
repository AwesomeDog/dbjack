import { completionStatus } from "@codemirror/autocomplete";
import { javascript } from "@codemirror/lang-javascript";
import { sql } from "@codemirror/lang-sql";
import { Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import CodeMirror from "@uiw/react-codemirror";
import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CopyPlus, FileCode, FileDown, Minus, Pencil, Plus, RefreshCw, Rows3, Send, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { EMPTY_PENDING, pendingCount, buildChanges, flattenDocs, toExt, type Pending } from "./editing";
import { Grid, JsonTree } from "../components/Grid";
import type { Cell, Column, DataSource, Engine, TableInfo } from "../lib";
import { api, cellText, cn, dbSchemas, extText, isObj, isSql, quoteIdent, readOnly, sqlLiteral, tintStyle } from "../lib";
import { sqlDialect } from "../components/CodeBox";
import type { DataTab } from "../store";
import { confirmAsk, log, newConsole, openDialog, openTab, sessionOf, setStatus, updateTab, useStore } from "../store";
import { Button, CM, DM, IconButton, Input, Modal, Select, Sep } from "../components/ui";

interface DataResp {
  query: string;
  columns: Column[];
  rows: Cell[][];
  docs?: unknown[];
  hasMore: boolean;
  key: string[] | null;
  ms: number;
  txOpen: boolean;
}

export function DataEditor({ tab, d }: { tab: DataTab; d: DataSource }) {
  const settings = useStore((s) => s.settings);
  const txOpen = useStore((s) => s.txOpen[tab.id]);
  const e = d.engine;
  const mongo = e === "mongodb";
  const size = tab.size ?? settings.pageSize;
  const session = sessionOf(tab.id);
  const tx = tab.tx ?? "auto";
  const [filterInput, setFilterInput] = useState(tab.filter);
  const [orderInput, setOrderInput] = useState(tab.order);
  const [projInput, setProjInput] = useState(tab.projection ?? "");
  const [data, setData] = useState<DataResp | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState<Pending>(EMPTY_PENDING);
  const [exact, setExact] = useState<number | null>(null);
  const [mongoView, setMongoView] = useState<"tree" | "table" | "text">("tree");
  const [recordView, setRecordView] = useState(false);
  const [selRows, setSelRows] = useState<number[]>([]);
  const [reload, setReload] = useState(0);
  const [docEdit, setDocEdit] = useState<{ index: number | null; text: string } | null>(null);
  const [fks, setFks] = useState<TableInfo["fks"]>([]);
  const metaVersion = useStore((s) => s.metaVersion);
  const docs = data?.docs ?? [];
  // Writes need the _id that the actual response carries; a projection can omit it.
  const ro = readOnly(e) || (mongo && docs.length > 0 && !docs.every((d) => isObj(d) && "_id" in d));
  useEffect(() => { setFilterInput(tab.filter); setOrderInput(tab.order); }, [tab.filter, tab.order]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    api<DataResp>("data/query", { session, ds: d.id, ns: tab.ns, object: tab.object, kind: tab.objectKind, filter: tab.filter, order: tab.order, projection: tab.projection ?? "", page: tab.page, size, tx })
      .then((r) => {
        if (!live) return;
        setData(r);
        setPending(EMPTY_PENDING);
        useStore.setState((s) => ({ txOpen: { ...s.txOpen, [tab.id]: r.txOpen } }));
        setStatus(`${tab.object}: ${r.rows.length || r.docs?.length || 0} rows in ${r.ms} ms`);
      })
      .catch((err) => live && setError((err as Error).message))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [tab.object, tab.ns.join("/"), tab.page, tab.filter, tab.order, tab.projection, size, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  // Foreign keys of the open table drive "Go to Related Rows" in the grid's context menu.
  useEffect(() => {
    if (!isSql(e) || e === "elasticsearch") { setFks([]); return; }
    let live = true;
    api<TableInfo>("meta/table", { ds: d.id, ns: tab.ns, object: tab.object })
      .then((t) => live && setFks(t.fks ?? []), () => live && setFks([]));
    return () => { live = false; };
  }, [d.id, tab.ns.join("/"), tab.object, metaVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const flat = useMemo(() => (mongo && data?.docs ? flattenDocs(data.docs) : null), [mongo, data]);
  const columns = flat?.columns ?? data?.columns ?? [];
  const baseRows = flat?.rows ?? data?.rows ?? [];
  const key = mongo ? ["_id"] : data?.key ?? [];
  const noKey = !mongo && data !== null && !key.length;
  const editable = !ro && !noKey;
  const rowCount = baseRows.length + pending.added.length;
  const getCell = (r: number, c: number): Cell => {
    const k = `${r}:${c}`;
    if (k in pending.edits) return pending.edits[k];
    if (r >= baseRows.length) return pending.added[r - baseRows.length]?.[c] ?? null;
    return baseRows[r]?.[c] ?? null;
  };
  const changes = pendingCount(pending);
  const total = exact ?? (data && !data.hasMore ? tab.page * size + baseRows.length : null);
  const lastPage = total !== null ? Math.max(0, Math.ceil(total / size) - 1) : null;
  const discardOk = async () => {
    if (changes && !(await confirmAsk(`Discard ${changes} pending change(s)?`, "Discard"))) return false;
    setPending(EMPTY_PENDING);
    setSelRows([]);
    return true;
  };
  const apply = async (patch: Partial<DataTab>) => { if (!(await discardOk())) return; updateTab(tab.id, patch); setExact(null); };

  const submit = async (opts: { preview?: boolean; commit?: boolean } = {}) => {
    if (!changes) return;
    const c = buildChanges(columns, key, baseRows, pending);
    if (mongo) {
      c.updates = c.updates.map((u) => ({ ...u, set: Object.fromEntries(Object.entries(u.set).map(([k, v]) => [k, toExt(v, baseRows[0]?.[columns.findIndex((x) => x.name === k)])])) }));
      c.inserts = c.inserts.map((ins) => Object.fromEntries(Object.entries(ins as Record<string, Cell>).filter(([, v]) => v !== null && !(isObj(v) && "$default" in v)).map(([k, v]) => [k, toExt(v, null)])));
    }
    try {
      const r = await api<{ statements: string[]; txOpen: boolean }>("data/submit", { session, ds: d.id, ns: tab.ns, object: tab.object, tx, ...c, preview: !!opts.preview, commit: !!opts.commit });
      if (opts.preview) {
        openDialog({ kind: "statement", title: "Preview Pending Changes", ds: d.id, ns: tab.ns, sql: r.statements.join("\n"), readOnly: true, note: "Review only — Submit runs these changes in the grid. Copy / Open in Console to run or edit them separately." });
        return;
      }
      log(r.statements.map((s) => ({ kind: "stmt" as const, text: `${tab.ns.join(".")}> ${s}` })));
      useStore.setState((s) => ({ txOpen: { ...s.txOpen, [tab.id]: r.txOpen } }));
      setStatus(`${r.statements.length} change(s) submitted${r.txOpen ? " — transaction open: Commit or Rollback" : ""}`);
      setReload((x) => x + 1);
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
      setStatus("Submit failed — see Output");
    }
  };
  const txAction = async (action: "commit" | "rollback") => {
    try {
      const r = await api<{ txOpen: boolean }>("tx", { session, ds: d.id, ns: tab.ns, action });
      useStore.setState((s) => ({ txOpen: { ...s.txOpen, [tab.id]: r.txOpen } }));
      log([{ kind: "info", text: `${action.toUpperCase()} completed` }]);
      setReload((x) => x + 1);
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
    }
  };
  const revert = (all: boolean) => {
    if (all || !selRows.length) return setPending(EMPTY_PENDING);
    setPending((p) => ({
      edits: Object.fromEntries(Object.entries(p.edits).filter(([k]) => !selRows.includes(Number(k.split(":")[0])))),
      added: p.added.filter((_, i) => !selRows.includes(baseRows.length + i)),
      deleted: p.deleted.filter((r) => !selRows.includes(r)),
    }));
  };
  const addRow = (from?: number) => setPending((p) => ({
    ...p,
    added: [...p.added, columns.map((col, i) => {
      if (from !== undefined) return col.key || col.name === "_id" ? (mongo ? null : { $default: true }) : getCell(from, i);
      return col.key || col.default ? { $default: true } : null;
    })],
  }));
  const deleteRows = (rows: number[]) => setPending((p) => ({ ...p, deleted: [...new Set([...p.deleted, ...rows])] }));
  const filterBy = (r: number, c: number, op: "=" | "<>") => {
    const v = getCell(r, c);
    const col = columns[c].name;
    let f: string;
    if (mongo) {
      const val = isObj(v) ? extText(v) ?? JSON.stringify(v) : JSON.stringify(v);
      f = op === "=" ? `{ "${col}": ${val} }` : `{ "${col}": { $ne: ${val} } }`;
    } else {
      const qc = quoteIdent(e, col);
      f = v === null ? `${qc} IS ${op === "=" ? "" : "NOT "}NULL` : `${qc} ${op} ${typeof v === "number" ? v : `'${cellText(v).replace(/'/g, "''")}'`}`;
    }
    apply({ filter: f, page: 0 });
  };
  /** Foreign keys containing the clicked column, with the WHERE that opens the referenced row(s). */
  const related = (r: number, c: number) => {
    const col = columns[c]?.name;
    if (!col) return [];
    return fks.filter((fk) => fk.columns.includes(col)).map((fk) => {
      const parts: string[] = [];
      let usable = true;
      for (let i = 0; i < fk.columns.length; i++) {
        const ci = columns.findIndex((x) => x.name === fk.columns[i]);
        const v = ci < 0 ? null : getCell(r, ci);
        const rc = fk.refColumns[i];
        if (!rc || v === null || (isObj(v) && ("$default" in v || "$trunc" in v || "$bin" in v))) { usable = false; break; }
        parts.push(`${quoteIdent(e, rc)} = ${sqlLiteral(e, v)}`);
      }
      return { fk, filter: parts.join(" AND "), usable };
    });
  };
  const fkNS = (fk: TableInfo["fks"][number]) =>
    !fk.refSchema ? tab.ns : dbSchemas(e) ? [tab.ns[0], fk.refSchema] : [fk.refSchema];
  const goToRelated = (rel: ReturnType<typeof related>[number]) => {
    openTab({ kind: "data", ds: d.id, ns: fkNS(rel.fk), object: rel.fk.refTable, objectKind: "table", filter: rel.filter, order: "", page: 0 });
    setStatus(`${rel.fk.refTable} where ${rel.filter}`);
  };
  const loadFull = async (r: number, c: number): Promise<Cell> => {
    const keyCols = key.length ? key : columns.map((x) => x.name);
    const k = Object.fromEntries(keyCols.map((kc) => [kc, baseRows[r][columns.findIndex((x) => x.name === kc)]]));
    return (await api<{ value: Cell }>("data/cell", { ds: d.id, ns: tab.ns, object: tab.object, key: k, column: columns[c].name })).value;
  };
  const docSubmit = async (body: object) => {
    try {
      const r = await api<{ statements: string[] }>("data/submit", { session, ds: d.id, ns: tab.ns, object: tab.object, tx, updates: [], inserts: [], deletes: [], ...body });
      log(r.statements.map((s) => ({ kind: "stmt" as const, text: `${tab.ns.join(".")}> ${s}` })));
      setReload((x) => x + 1);
      return true;
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
      setStatus("Failed — see Output");
      return false;
    }
  };
  const showGrid = !mongo || mongoView === "table";
  const recordRow = selRows[0];
  const sortInfo = (() => {
    if (mongo) { const m = tab.order.match(/^\s*\{\s*["']?([\w.]+)["']?\s*:\s*(-?1)\s*\}\s*$/); return m ? { col: m[1], dir: m[2] === "-1" ? ("desc" as const) : ("asc" as const) } : null; }
    const m = tab.order.match(/^\s*["`[]?([\w.]+)["`\]]?(?:\s+(asc|desc))?\s*$/i);
    return m ? { col: m[1], dir: m[2]?.toLowerCase() === "desc" ? ("desc" as const) : ("asc" as const) } : null;
  })();
  const qcol = (c: string) => quoteIdent(e, c);
  // Clicking a header cycles ASC → DESC → none and changes ORDER BY / sort.
  const sortBy = (col: string) => {
    const next = sortInfo?.col !== col ? "asc" : sortInfo.dir === "asc" ? "desc" : null;
    apply({ order: !next ? "" : mongo ? `{ ${JSON.stringify(col)}: ${next === "asc" ? 1 : -1} }` : `${qcol(col)} ${next.toUpperCase()}` });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-line bg-panel px-2">
        <IconButton title="First Page" disabled={tab.page === 0} onClick={() => apply({ page: 0 })}><ChevronsLeft /></IconButton>
        <IconButton title="Previous Page" disabled={tab.page === 0} onClick={() => apply({ page: tab.page - 1 })}><ChevronLeft /></IconButton>
        <DM.Root>
          <DM.Trigger asChild>
            <button className="rounded px-1.5 py-0.5 tabular-nums hover:bg-hover" title="Click to count rows">
              {baseRows.length ? `${tab.page * size + 1}-${tab.page * size + baseRows.length}` : "0"}
              <span className="text-muted"> of {total !== null ? total.toLocaleString() : `${tab.page * size + baseRows.length}+`}</span>
            </button>
          </DM.Trigger>
          <DM.Content>
            <DM.Item onSelect={async () => {
              try { setExact((await api<{ count: number }>("data/count", { session, ds: d.id, ns: tab.ns, object: tab.object, filter: tab.filter })).count); } catch (err) { setStatus((err as Error).message); }
            }}>Count Rows</DM.Item>
            <DM.Sep />
            <DM.Label>Page size</DM.Label>
            {[10, 100, 500, 1000, 5000].map((n) => <DM.Item key={n} checked={size === n} onSelect={() => apply({ size: n, page: 0 })}>{n}</DM.Item>)}
          </DM.Content>
        </DM.Root>
        <IconButton title="Next Page" disabled={!data?.hasMore} onClick={() => apply({ page: tab.page + 1 })}><ChevronRight /></IconButton>
        <IconButton title="Last Page" disabled={!data?.hasMore} onClick={async () => {
          if (!(await discardOk())) return;
          try {
            const n = exact ?? (await api<{ count: number }>("data/count", { session, ds: d.id, ns: tab.ns, object: tab.object, filter: tab.filter })).count;
            setExact(n);
            updateTab(tab.id, { page: Math.max(0, Math.ceil(n / size) - 1) });
          } catch (err) { setStatus((err as Error).message); }
        }}><ChevronsRight /></IconButton>
        <Sep />
        <IconButton title="Reload Page" onClick={async () => (await discardOk()) && setReload((x) => x + 1)}><RefreshCw className={loading ? "animate-spin" : ""} /></IconButton>
        <Sep />
        {noKey && <span className="text-[11px] text-muted">no key · read-only</span>}
        {editable && (<>
        <IconButton title="Add Row" onClick={() => (mongo && mongoView !== "table" ? setDocEdit({ index: null, text: "{\n  \n}" }) : addRow())}><Plus /></IconButton>
        <IconButton title="Clone Row" onClick={() => selRows[0] !== undefined && addRow(selRows[0])} disabled={!selRows.length || !showGrid}><CopyPlus /></IconButton>
        <IconButton title="Delete Rows" onClick={() => deleteRows(selRows)} disabled={!selRows.length || !showGrid}><Minus /></IconButton>
        <Sep />
        <IconButton title="Revert Selected" disabled={!changes} onClick={() => revert(false)}><Undo2 /></IconButton>
        <Button variant={changes ? "primary" : "ghost"} disabled={!changes} className="h-6.5 px-2" title="Submit" onClick={() => submit()}>
          <Send className="size-3.5" />Submit{changes ? ` (${changes})` : ""}
        </Button>
        <Button variant="ghost" className="h-6.5 px-2" disabled={!changes} onClick={() => submit({ preview: true })}>Preview</Button>
        </>)}
        {isSql(e) && !ro && (
          <>
            <Sep />
            <span className="text-muted">Tx:</span>
            <Select value={tx} onChange={(ev) => txOpen ? setStatus("Commit or Rollback before changing Tx mode") : updateTab(tab.id, { tx: ev.target.value as "auto" | "manual" })}>
              <option value="auto">Auto</option>
              <option value="manual">Manual</option>
            </Select>
            {tx === "manual" && (
              <>
                <Button variant="ghost" className="h-6.5 px-2" disabled={!changes} onClick={() => submit({ commit: true })}>Submit and Commit</Button>
                <IconButton title="Commit" onClick={() => txAction("commit")}><Check className="text-ok" /></IconButton>
                <IconButton title="Rollback" onClick={() => txAction("rollback")}><Undo2 className="text-danger" /></IconButton>
                {txOpen && <span className="rounded bg-[#e6b450]/25 px-1.5 text-[11px]">transaction open</span>}
              </>
            )}
          </>
        )}
        <div className="flex-1" />
        {mongo && (
          <div className="mr-1 flex rounded-md border border-line p-0.5">
            {(["tree", "table", "text"] as const).map((m) => <button key={m} onClick={() => setMongoView(m)} className={cn("rounded px-2 text-[12px] capitalize", mongoView === m && "bg-selected")}>{m}</button>)}
          </div>
        )}
        {showGrid && <IconButton title="Record View" active={recordView} onClick={() => setRecordView(!recordView)}><Rows3 /></IconButton>}
        {!mongo && <IconButton title="Go to DDL" onClick={() => openTab({ kind: "ddl", ds: d.id, ns: tab.ns, object: tab.object, objectKind: tab.objectKind })}><FileCode /></IconButton>}
        <IconButton title="Export Data (current filter)" onClick={() => openDialog({ kind: "export", ds: d.id, ns: tab.ns, objects: [tab.object], filter: tab.filter, order: tab.order })}><FileDown /></IconButton>
      </div>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel px-2 font-mono text-[12.5px]">
        {mongo ? (
          <>
            <FilterInput label="filter" value={filterInput} onChange={setFilterInput} onApply={() => apply({ filter: filterInput, page: 0 })} placeholder="{ status: 'paid' }" />
            <FilterInput label="projection" value={projInput} onChange={setProjInput} onApply={() => apply({ projection: projInput })} placeholder="{ email: 1 }" className="max-w-56" />
            <FilterInput label="sort" value={orderInput} onChange={setOrderInput} onApply={() => apply({ order: orderInput })} placeholder="{ createdAt: -1 }" className="max-w-56" />
          </>
        ) : (
          <>
            <SqlFilterInput label="WHERE" engine={e} table={tab.object} columns={columns} value={filterInput} onChange={setFilterInput} onApply={(v) => apply({ filter: v, page: 0 })} placeholder="status = 'paid'" />
            <SqlFilterInput label="ORDER BY" engine={e} table={tab.object} columns={columns} value={orderInput} onChange={setOrderInput} onApply={(v) => apply({ order: v })} placeholder="created_at DESC" />
          </>
        )}
      </div>
      <div className="flex min-h-0 flex-1" style={tintStyle(d)}>
        <div className="relative min-w-0 flex-1">
          {error ? <div className="h-full overflow-auto bg-editor p-4 font-mono text-[12.5px] whitespace-pre-wrap text-danger">{error}</div> : showGrid ? (
            <Grid
              columns={columns}
              rowCount={rowCount}
              getCell={getCell}
              rowOffset={tab.page * size}
              table={mongo ? tab.object : tab.object}
              loadFull={!mongo ? loadFull : undefined}
              rowStatus={(r) => (pending.deleted.includes(r) ? "deleted" : r >= baseRows.length ? "added" : undefined)}
              isModified={(r, c) => `${r}:${c}` in pending.edits}
              onEdit={editable ? (r, c, v) => setPending((p) => ({ ...p, edits: { ...p.edits, [`${r}:${c}`]: v } })) : undefined}
              sort={sortInfo}
              onSort={sortBy}
              onSelectionChange={setSelRows}
              menu={(r, c, sel) => {
                const rels = related(r, c);
                return (
                <>
                  <CM.Sep />
                  <CM.Item onSelect={() => filterBy(r, c, "=")}>Filter by {columns[c]?.name} = this value</CM.Item>
                  <CM.Item onSelect={() => filterBy(r, c, "<>")}>Filter by {columns[c]?.name} &lt;&gt; this value</CM.Item>
                  {rels.length > 0 && (
                    <CM.Sub label="Go to Related Rows">
                      {rels.map((rel) => (
                        <CM.Item key={rel.fk.name} disabled={!rel.usable} onSelect={() => goToRelated(rel)}>
                          <span>{rel.fk.refTable} · {rel.fk.refColumns.join(", ")}</span>
                          {!rel.usable && <span className="ml-auto pl-4 text-[11px] opacity-60">no FK value</span>}
                        </CM.Item>
                      ))}
                    </CM.Sub>
                  )}
                  {editable && <CM.Sep />}
                  {editable && <CM.Item onSelect={() => addRow()}>Add Row</CM.Item>}
                  {editable && (<>
                  <CM.Item onSelect={() => addRow(r)}>Clone Row</CM.Item>
                  <CM.Item danger onSelect={() => deleteRows(sel.rows)}>Delete {sel.rows.length > 1 ? `${sel.rows.length} Rows` : "Row"}</CM.Item>
                  <CM.Item onSelect={() => revert(false)} disabled={!changes}>Revert Selected</CM.Item>
                  <CM.Item onSelect={() => revert(true)} disabled={!changes}>Revert All</CM.Item>
                  </>)}
                </>
                );
              }}
            />
          ) : mongoView === "tree" ? (
            <div className="h-full overflow-auto bg-editor/80 p-2">
              {docs.map((doc, i) => (
                <div key={i} className="group relative">
                  <JsonTree name={`(${tab.page * size + i + 1}) ${isObj(doc) && isObj(doc._id) ? extText(doc._id) ?? "" : isObj(doc) ? JSON.stringify(doc._id) : ""}`} value={doc} depth={1} />
                  {!ro && <div className="absolute top-0 right-2 hidden gap-1 group-hover:flex">
                    <IconButton title="Edit Document" onClick={() => setDocEdit({ index: i, text: JSON.stringify(doc, null, 2) })}><Pencil /></IconButton>
                    <IconButton title="Clone Document" onClick={() => { const c = { ...(doc as object) } as Record<string, unknown>; delete c._id; setDocEdit({ index: null, text: JSON.stringify(c, null, 2) }); }}><CopyPlus /></IconButton>
                    <IconButton title="Delete Document" onClick={async () => { if (await confirmAsk("Delete this document?", "Delete")) docSubmit({ deletes: [{ key: { _id: (doc as Record<string, unknown>)._id } }] }); }}><Minus /></IconButton>
                  </div>}
                </div>
              ))}
              {!docs.length && !loading && <div className="p-4 text-muted">No documents</div>}
            </div>
          ) : (
            <pre className="h-full overflow-auto bg-editor/80 p-3 font-mono text-[12.5px] select-text">{docs.map((doc) => JSON.stringify(doc, null, 2)).join("\n")}</pre>
          )}
          {loading && <div className="absolute inset-x-0 top-0 h-0.5 animate-pulse bg-accent" />}
        </div>
        {recordView && showGrid && (
          <div className="w-80 shrink-0 overflow-auto border-l border-line bg-panel p-3">
            <div className="mb-2 font-semibold">Record View {recordRow !== undefined ? `· row ${recordRow + 1 + tab.page * size}` : ""}</div>
            {recordRow === undefined ? <div className="text-muted">Select a row.</div> : columns.map((col, c) => {
              const v = getCell(recordRow, c);
              return (
                <label key={col.name} className="mb-2 block">
                  <div className="mb-0.5 flex gap-1 text-[12px]"><span className="font-medium">{col.name}</span><span className="text-muted">{col.type}</span></div>
                  <Input
                    className={cn("font-mono text-[12px]", `${recordRow}:${c}` in pending.edits && "bg-modified")}
                    value={v === null ? "" : cellText(v)}
                    placeholder="<null>"
                    readOnly={!editable || (isObj(v) && ("$bin" in v || "$trunc" in v))}
                    onChange={(ev) => { const val = ev.target.value; setPending((p) => ({ ...p, edits: { ...p.edits, [`${recordRow}:${c}`]: typeof v === "number" && val !== "" && !isNaN(Number(val)) ? Number(val) : val } })); }}
                  />
                </label>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex h-6 shrink-0 items-center gap-2 border-t border-line bg-panel px-2 text-[12px] text-muted">
        <span className="truncate font-mono">{data?.query.replace(/\n/g, " ")}</span>
        {data && <button className="shrink-0 text-accent hover:underline" onClick={() => newConsole(d.id, tab.ns, data.query + (mongo ? "" : ";"))}>Open in Console</button>}
        {lastPage !== null && <span className="ml-auto shrink-0">page {tab.page + 1} / {lastPage + 1}</span>}
      </div>
      {docEdit && (
        <DocEditor
          title={docEdit.index === null ? "Insert Document" : "Edit Document"}
          text={docEdit.text}
          onClose={() => setDocEdit(null)}
          onSave={async (doc) => {
            const body = docEdit.index === null ? { inserts: [{ $doc: doc }] } : { updates: [{ key: { _id: (docs[docEdit.index] as Record<string, unknown>)._id }, set: { $doc: doc } }] };
            if (await docSubmit(body)) setDocEdit(null);
          }}
        />
      )}
    </div>
  );
}

function DocEditor({ title, text: initial, onClose, onSave }: { title: string; text: string; onClose: () => void; onSave: (doc: unknown) => void }) {
  const theme = useStore((s) => s.settings.theme);
  const [text, setText] = useState(initial);
  const [err, setErr] = useState("");
  return (
    <Modal open onClose={onClose} title={title} width={680} footer={
      <>
        <span className="mr-auto text-[12px] text-danger">{err}</span>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={() => { try { onSave(JSON.parse(text)); } catch (e) { setErr((e as Error).message); } }}>Apply</Button>
      </>
    }>
      <div className="mb-2 text-[12px] text-muted">Extended JSON, e.g. {'{"_id": {"$oid": "…"}, "at": {"$date": "2026-01-01T00:00:00Z"}}'}</div>
      <div className="h-96 overflow-hidden rounded-md border border-line">
        <CodeMirror value={text} onChange={setText} height="384px" theme={theme === "darcula" ? "dark" : "light"} extensions={[javascript()]} basicSetup={{ foldGutter: true, searchKeymap: false }} />
      </div>
    </Modal>
  );
}

function FilterInput({ label, value, onChange, onApply, placeholder, className }: { label: string; value: string; onChange: (v: string) => void; onApply: () => void; placeholder?: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-1 items-center gap-1.5", className)}>
      <span className="shrink-0 text-kw">{label}</span>
      <input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && onApply()}
        className="h-6 min-w-0 flex-1 rounded bg-transparent px-1 outline-none placeholder:text-muted/60 focus:bg-editor"
      />
    </div>
  );
}

/** WHERE / ORDER BY field: one-line SQL editor completing the table's columns and keywords as you type. */
function SqlFilterInput({ label, engine, table, columns, value, onChange, onApply, placeholder }: { label: string; engine: Engine; table: string; columns: Column[]; value: string; onChange: (v: string) => void; onApply: (v: string) => void; placeholder?: string }) {
  const theme = useStore((s) => s.settings.theme);
  const cols = JSON.stringify(columns.map((c) => ({ label: c.name, detail: c.type, type: "property", boost: 50 })));
  const applyRef = useRef(onApply);
  applyRef.current = onApply;
  const extensions = useMemo(
    () => [
      sql({ dialect: sqlDialect(engine), schema: { [table]: JSON.parse(cols) }, defaultTable: table, upperCaseKeywords: true }),
      Prec.highest(keymap.of([{ key: "Enter", run: (v) => completionStatus(v.state) !== "active" && (applyRef.current(v.state.doc.toString()), true) }])),
      EditorView.theme({ "&": { backgroundColor: "transparent", fontSize: "12.5px" }, "&.cm-focused": { outline: "none", backgroundColor: "var(--color-editor)" }, ".cm-content": { padding: "3px 0" }, ".cm-line": { padding: "0 4px" }, ".cm-scroller": { overflow: "hidden" } }),
    ],
    [engine, table, cols],
  );
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="shrink-0 text-kw">{label}</span>
      <CodeMirror
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        theme={theme === "darcula" ? "dark" : "light"}
        extensions={extensions}
        basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false, searchKeymap: false }}
        className="min-w-0 flex-1 overflow-hidden rounded"
      />
    </div>
  );
}