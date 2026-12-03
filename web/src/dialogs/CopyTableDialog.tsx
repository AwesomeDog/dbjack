import { useEffect, useState } from "react";
import type { TableInfo, TreeNode } from "../lib";
import { dbSchemas, api, dsLabel, isSql, now } from "../lib";
import type { Dialog as DialogState } from "../store";
import { closeDialog, dsById, endTask, invalidateTree, log, setStatus, startTask, useStore } from "../store";
import { Button, Modal, Select } from "../components/ui";

type Col = { name: string; type: string };

export function CopyTableDialog({ ds, ns, objects }: Extract<DialogState, { kind: "copyTable" }>) {
  const d = dsById(ds)!;
  const targets = useStore((s) => s.datasources).filter((x) => x.engine === d.engine);
  const [to, setTo] = useState(targets.find((x) => x.id !== ds)?.id ?? ds);
  const [nsOpts, setNsOpts] = useState<string[][]>([]);
  const [toNs, setToNs] = useState("");
  const [mode, setMode] = useState("both");
  const sql = isSql(d.engine) && d.engine !== "elasticsearch";
  const single = objects.length === 1;
  const [srcCols, setSrcCols] = useState<Col[]>([]);
  const [targetCols, setTargetCols] = useState<string[]>([]);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const mapEnabled = sql && single && mode === "both" && targetCols.length > 0;
  const mapOf = (i: number) => mapping[i] ?? (targetCols.includes(srcCols[i].name) ? srcCols[i].name : "");
  const mapped = mapEnabled ? srcCols.map((c, i) => ({ source: c.name, target: mapOf(i) })).filter((m) => m.target) : [];
  useEffect(() => {
    (async () => {
      try {
        const top = await api<TreeNode[]>("meta/children", { ds: to, kind: "datasource", ns: [] });
        let opts = top.map((n) => n.ns);
        if (dbSchemas(d.engine)) {
          opts = [];
          for (const db of top) opts.push(...(await api<TreeNode[]>("meta/children", { ds: to, kind: "database", ns: db.ns })).map((s) => s.ns));
        }
        if (to === ds) opts = opts.filter((o) => o.join("/") !== ns.join("/"));
        setNsOpts(opts);
        setToNs((opts.find((o) => o.join("/") === ns.join("/")) ?? opts[0] ?? []).join("/"));
      } catch (err) {
        setStatus((err as Error).message);
      }
    })();
  }, [to]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!sql || !single) return;
    api<TableInfo>("meta/table", { ds, ns, object: objects[0] }).then(
      (t) => setSrcCols(t.columns.filter((c) => !c.generated && !c.extra?.toUpperCase().includes("GENERATED")).map((c) => ({ name: c.name, type: c.type }))),
      () => setSrcCols([]),
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setMapping({});
    if (!sql || !single || mode !== "both" || !toNs) {
      setTargetCols([]);
      return;
    }
    api<TableInfo>("meta/table", { ds: to, ns: toNs.split("/"), object: objects[0] }).then(
      (t) => setTargetCols(t.columns.map((c) => c.name)),
      () => setTargetCols([]),
    );
  }, [to, toNs, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = async () => {
    const ac = new AbortController();
    const td = dsById(to)!;
    const task = startTask(`Copy to ${dsLabel(td)}`, () => ac.abort());
    setStatus(`Copy to ${dsLabel(td)}…`);
    try {
      const resp = await fetch("api/copy", { method: "POST", body: JSON.stringify({ ds, ns, objects, target: to, targetNs: toNs.split("/"), mode, mapping: mapped }), signal: ac.signal });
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
          if (ev.warning) log([{ kind: "warn", text: `Copy: ${ev.warning}` }]);
          if (ev.finished) log([{ kind: "info", text: `Copy ${ev.object}: ${ev.rows.toLocaleString()} rows` }]);
          if (ev.object) setStatus(`Copy ${ev.object}: ${(ev.rows ?? 0).toLocaleString()} rows`);
          if (ev.done) setStatus(`Copy to ${dsLabel(td)} finished · ${now()}`);
        }
      }
      invalidateTree(to);
      closeDialog();
    } catch (err) {
      log([{ kind: "error", text: `Copy failed: ${(err as Error).message}` }]);
      setStatus("Copy failed — see Output");
    } finally {
      endTask(task);
    }
  };
  return (
    <Modal open onClose={closeDialog} width={620} title="Copy Table to" footer={<><Button onClick={closeDialog}>Cancel</Button><Button variant="primary" disabled={!toNs || (mapEnabled && mapped.length === 0)} onClick={go}>Copy</Button></>}>
      <div className="grid grid-cols-[140px_1fr] items-center gap-x-4 gap-y-3">
        <div className="text-muted">Source</div>
        <div><b>{dsLabel(d)}</b> · {ns.join(".")} · {objects.join(", ")}</div>
        <div className="text-muted">Target data source</div>
        <Select value={to} onChange={(ev) => setTo(ev.target.value)} className="w-72">{targets.map((x) => <option key={x.id} value={x.id}>{dsLabel(x)} ({x.host})</option>)}</Select>
        <div className="text-muted">Target namespace</div>
        <Select value={toNs} onChange={(ev) => setToNs(ev.target.value)} className="w-72">{nsOpts.map((n) => <option key={n.join("/")} value={n.join("/")}>{d.engine === "redis" ? `db${n[0]}` : n.join(".")}</option>)}</Select>
        {d.engine !== "redis" && (
          <>
            <div className="text-muted">Copy</div>
            <Select value={mode} onChange={(ev) => setMode(ev.target.value)} className="w-72"><option value="both">Structure and data</option><option value="structure">Structure only</option></Select>
          </>
        )}
      </div>
      <div className="mt-4 mb-1.5 font-semibold">{mapEnabled ? "Column mapping" : "Mapping"}</div>
      {mapEnabled ? (
        <>
          <div className="max-h-40 overflow-auto rounded-md border border-line">
            {srcCols.map((c, i) => (
              <div key={c.name} className="flex h-7 items-center gap-3 border-b border-line px-2 last:border-0">
                <span className="w-48 truncate font-mono">{c.name}</span>
                <span className="text-muted">→</span>
                <Select value={mapOf(i)} onChange={(ev) => setMapping({ ...mapping, [i]: ev.target.value })} className="w-48">
                  <option value="">(skip)</option>
                  {targetCols.map((t) => <option key={t}>{t}</option>)}
                </Select>
                <span className="ml-auto font-mono text-[12px] text-muted">{c.type}</span>
              </div>
            ))}
          </div>
          <div className="mt-2 text-[12px] text-muted">Target table exists — map columns, rename them, or pick (skip) to leave a column out.</div>
        </>
      ) : (
        <div className="max-h-40 overflow-auto rounded-md border border-line">
          {objects.map((o) => (
            <div key={o} className="flex h-7 items-center gap-3 border-b border-line px-2 last:border-0">
              <span className="font-mono">{o}</span><span className="text-muted">→</span><span className="font-mono">{toNs.replace("/", ".")}{d.engine === "redis" ? "" : "." + o}</span>
              <span className="ml-auto text-[12px] text-muted">{d.engine === "redis" ? "DUMP / RESTORE (replace)" : "create if missing, otherwise append rows (conflicts abort the copy)"}</span>
            </div>
          ))}
        </div>
      )}
      {targets.length < 2 && <div className="mt-3 text-[12px] text-muted">Only data sources of the same engine are valid targets; the source namespace is excluded to avoid copying an object onto itself.</div>}
    </Modal>
  );
}