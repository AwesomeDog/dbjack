import { useEffect, useState } from "react";
import type { TableInfo } from "../lib";
import { api, dsLabel, isSql } from "../lib";
import type { ExportDialog as ExportSpec } from "../store";
import { closeDialog, confirmAsk, dsById, log, setStatus } from "../store";
import { Button, Input, Modal, Select } from "../components/ui";

let listening = false;

function download(spec: object) {
  if (!listening) {
    listening = true;
    window.addEventListener("message", (ev) => {
      const msg = (ev.data as { dbjackExportError?: string })?.dbjackExportError;
      if (msg) {
        log([{ kind: "error", text: `Export failed: ${msg}` }]);
        setStatus("Export failed — see Output");
      }
    });
  }
  let frame = document.getElementById("dbjack-dl") as HTMLIFrameElement | null;
  if (!frame) {
    frame = document.createElement("iframe");
    frame.id = frame.name = "dbjack-dl";
    frame.style.display = "none";
    document.body.append(frame);
  }
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "api/export";
  form.target = "dbjack-dl";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "spec";
  input.value = JSON.stringify(spec);
  form.append(input);
  document.body.append(form);
  form.submit();
  form.remove();
}

export function ExportDialogView(p: ExportSpec) {
  const d = dsById(p.ds)!;
  const e = d.engine;
  const formats: [string, string][] = e === "elasticsearch" ? [["csv", "CSV"], ["json", "JSON"], ["ndjson", "ndjson"]] : isSql(e) ? [["sql", "SQL Inserts"], ["csv", "CSV"], ["json", "JSON"], ["ndjson", "ndjson"]] : e === "mongodb" ? [["json", "JSON"], ["ndjson", "ndjson"], ["csv", "CSV"]] : [["redis", "Redis commands"], ["json", "JSON"]];
  const [fmt, setFmt] = useState(formats[0][0]);
  const [sqlMode, setSqlMode] = useState("both");
  const [batch, setBatch] = useState(100);
  const [sep, setSep] = useState(",");
  const [header, setHeader] = useState(true);
  const [bom, setBom] = useState(false);
  const [gzip, setGzip] = useState(false);
  const [cols, setCols] = useState<string[]>([]);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [mongoCols, setMongoCols] = useState("");
  const single = p.objects.length === 1 && !p.query;
  useEffect(() => {
    if (single && isSql(e)) api<TableInfo>("meta/table", { ds: p.ds, ns: p.ns, object: p.objects[0] }).then((t) => setCols(t.columns.map((c) => c.name)), () => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const multi = !p.query && p.objects.length !== 1 && e !== "redis";
  const name = multi ? `${p.ns.join("_") || dsLabel(d)}.zip` : `${p.query ? "result" : (p.objects[0] ?? p.ns.join("_")).replace(/[*:]+$/, "") || "export"}.${fmt}${gzip ? ".gz" : ""}`;
  const go = async () => {
    if (p.query && p.title !== "Execute to File" && !(await confirmAsk("Exporting the complete result re-runs this statement. Statements with side effects (nextval, random(), data-changing CTEs) run again. Continue?", "Export"))) return;
    download({
      ds: p.ds, ns: p.ns, objects: p.objects, filter: p.filter ?? "", order: p.order ?? "", query: p.query ?? "", session: p.session ?? "",
      cursor: p.cursor ?? 0, selFrom: p.selFrom ?? 0, selTo: p.selTo ?? 0, mode: p.mode ?? "all", table: p.table ?? "",
      format: fmt, sqlMode, batch, delimiter: sep, header, bom, gzip: gzip && !multi,
      columns: e === "mongodb" ? mongoCols.split(",").map((s) => s.trim()).filter(Boolean) : picked && picked.length !== cols.length ? picked : [],
    });
    setStatus(`Export ${name} started — progress and cancel are in the browser's download manager`);
    closeDialog();
  };
  return (
    <Modal
      open
      onClose={closeDialog}
      width={660}
      title={p.title ?? "Export Data"}
      footer={
        <>
          <span className="mr-auto font-mono text-[12px] text-muted">{name}</span>
          <Button onClick={closeDialog}>Cancel</Button>
          <Button variant="primary" onClick={go}>{p.query && p.title === "Execute to File" ? "Execute" : "Export"}</Button>
        </>
      }
    >
      <div className="mb-3 text-[12.5px]">
        <span className="text-muted">{p.query ? "Query: " : "Objects: "}</span>
        {p.query ? <span className="font-mono">{p.query.slice(0, 200)}{p.query.length > 200 ? "…" : ""}</span> : p.objects.length ? p.objects.join(", ") : <span>all {e === "redis" ? "keys" : "tables"} in <b>{p.ns.join(".") || dsLabel(d)}</b></span>}
        {p.filter && <div><span className="text-muted">Filter: </span><span className="font-mono">{p.filter}</span></div>}
      </div>
      <div className="grid grid-cols-[130px_1fr] items-center gap-x-4 gap-y-3">
        <div className="text-muted">Format</div>
        <div className="flex flex-wrap gap-1">{formats.map(([k, l]) => <Button key={k} variant={fmt === k ? "primary" : "default"} onClick={() => setFmt(k)}>{l}</Button>)}</div>
        {fmt === "sql" && (
          <>
            <div className="text-muted">Content</div>
            <Select value={sqlMode} onChange={(ev) => setSqlMode(ev.target.value)} className="w-56" disabled={!!p.query}>
              <option value="both">Structure and data</option>
              <option value="structure">Structure only</option>
              <option value="data">Data only</option>
            </Select>
            <div className="text-muted">Rows per INSERT</div>
            <Input type="number" min={1} value={batch} onChange={(ev) => setBatch(Number(ev.target.value) || 1)} className="w-28" />
          </>
        )}
        {fmt === "csv" && (
          <>
            <div className="text-muted">Separator</div>
            <Select value={sep} onChange={(ev) => setSep(ev.target.value)} className="w-40"><option value=",">Comma ,</option><option value={"\t"}>Tab</option><option value=";">Semicolon ;</option><option value="|">Pipe |</option></Select>
            <div className="text-muted">Options</div>
            <div className="flex gap-4">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={header} onChange={(ev) => setHeader(ev.target.checked)} />Header row</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={bom} onChange={(ev) => setBom(ev.target.checked)} />Write BOM</label>
              <span className="text-muted">Quote: "</span>
            </div>
          </>
        )}
        {cols.length > 0 && (
          <>
            <div className="self-start text-muted">Columns</div>
            <div className="flex max-h-28 flex-wrap gap-x-4 gap-y-1 overflow-auto">
              {cols.map((c) => <label key={c} className="flex items-center gap-1.5 font-mono text-[12.5px]"><input type="checkbox" checked={(picked ?? cols).includes(c)} onChange={(ev) => setPicked(ev.target.checked ? [...(picked ?? cols), c] : (picked ?? cols).filter((x) => x !== c))} />{c}</label>)}
            </div>
          </>
        )}
        {e === "mongodb" && !p.query && (
          <>
            <div className="text-muted">Fields</div>
            <Input value={mongoCols} onChange={(ev) => setMongoCols(ev.target.value)} placeholder="all fields (or comma separated, e.g. _id, email)" className="font-mono" />
          </>
        )}
        <div className="text-muted">Output</div>
        <div>{multi ? <span>One file per object, packed into a zip</span> : <label className="flex items-center gap-1.5"><input type="checkbox" checked={gzip} onChange={(ev) => setGzip(ev.target.checked)} />Compress with gzip</label>}</div>
      </div>
      <div className="mt-4 rounded-md bg-hover/60 p-2.5 text-[12px] text-muted">The file streams through the browser's download manager; progress and cancel live there. {p.query ? (p.title === "Execute to File" ? "The statement is executed and the complete result is written." : "The query is re-executed and the complete, current result is written; it may differ from the rows shown in the grid.") : ""}</div>
    </Modal>
  );
}