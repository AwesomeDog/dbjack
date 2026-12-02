import { useEffect, useMemo, useState } from "react";
import { CodeBox } from "../components/CodeBox";
import { Grid } from "../components/Grid";
import type { Engine, TableInfo, TreeNode } from "../lib";
import { dbSchemas, api, dsLabel, human, isSql, now, qualified, quoteIdent } from "../lib";
import type { Dialog as DialogState } from "../store";
import { closeDialog, dsById, endTask, invalidateTree, log, setStatus, startTask } from "../store";
import { Button, Input, Modal, Select } from "../components/ui";

export function upload<T>(path: string, spec: object, file: File, label: string): Promise<T> {
  const xhr = new XMLHttpRequest();
  const task = startTask(label, () => xhr.abort());
  return new Promise<T>((resolve, reject) => {
    xhr.open("POST", `api/${path}?spec=${encodeURIComponent(JSON.stringify(spec))}`);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) setStatus(`${label}: ${human(ev.loaded)} / ${human(ev.total)}`, { progress: ev.loaded / ev.total });
    };
    xhr.upload.onload = () => setStatus(`${label}: finishing…`);
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 400) reject(new Error(data.error ?? xhr.statusText));
        else resolve(data);
      } catch {
        reject(new Error(xhr.responseText || xhr.statusText));
      }
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.onabort = () => reject(new Error("cancelled"));
    xhr.send(file);
  }).finally(() => endTask(task));
}

function parseCsv(text: string, sep: string, maxRows = 51): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < text.length && out.length < maxRows; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      out.push(row);
      row = [];
      cur = "";
    } else cur += ch;
  }
  if ((cur || row.length) && out.length < maxRows) { row.push(cur); out.push(row); }
  if (out[0]?.[0]) out[0][0] = out[0][0].replace(/^\uFEFF/, "");
  return out;
}

// Column types per kind of value: integer, decimal, timestamp, date, text.
const TYPES: Partial<Record<Engine, string[]>> = {
  sqlite: ["INTEGER", "REAL", "TEXT", "TEXT", "TEXT"],
  mysql: ["bigint", "decimal(18,4)", "datetime", "date", "text"],
  sqlserver: ["bigint", "decimal(18,4)", "datetime2", "date", "nvarchar(max)"],
  oracle: ["NUMBER(19)", "NUMBER(18,4)", "TIMESTAMP", "DATE", "VARCHAR2(4000)"],
};

function guessType(e: Engine, values: string[]) {
  const t = TYPES[e] ?? ["bigint", "numeric(18,4)", "timestamp", "date", "text"];
  const v = values.filter(Boolean);
  if (v.length && v.every((x) => /^-?\d{1,18}$/.test(x))) return t[0];
  if (v.length && v.every((x) => /^-?\d+(\.\d+)?$/.test(x))) return t[1];
  if (v.length && v.every((x) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(x))) return t[2];
  if (v.length && v.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x))) return t[3];
  return t[4];
}

function useTables(ds: string, ns: string[], engine: Engine) {
  const [tables, setTables] = useState<string[]>([]);
  useEffect(() => {
    api<TreeNode[]>("meta/children", { ds, kind: dbSchemas(engine) || engine === "sqlite" || engine === "oracle" ? "schema" : "database", ns }).then((nodes) => {
      const out: string[] = [];
      for (const n of nodes) {
        if (n.kind === "folder" && n.name === "tables") (n.children ?? []).forEach((t) => out.push(t.name));
        if (n.kind === "collection") out.push(n.name);
      }
      setTables(out);
    }, () => {});
  }, [ds, ns.join("/")]); // eslint-disable-line react-hooks/exhaustive-deps
  return tables;
}

export function ImportDialog({ ds, ns, table }: Extract<DialogState, { kind: "import" }>) {
  const d = dsById(ds)!;
  const e = d.engine;
  const tables = useTables(ds, ns, e);
  const [file, setFile] = useState<File | null>(null);
  const [raw, setRaw] = useState("");
  const [sep, setSep] = useState(",");
  const [header, setHeader] = useState(true);
  const [emptyNull, setEmptyNull] = useState(true);
  const [target, setTarget] = useState(table ?? "");
  const [newName, setNewName] = useState("imported");
  const [targetInfo, setTargetInfo] = useState<string[]>([]);
  const [tab, setTab] = useState<"source" | "target" | "ddl">("source");
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [ddlEdited, setDdlEdited] = useState<string | null>(null);
  const [typeEdits, setTypeEdits] = useState<Record<number, string>>({});
  const [single, setSingle] = useState(false);
  const format = !file ? "csv" : /\.ndjson$/i.test(file.name) || /\.jsonl$/i.test(file.name) ? "ndjson" : /\.json$/i.test(file.name) ? "json" : "csv";
  useEffect(() => {
    if (!target) return setTargetInfo([]);
    if (e === "mongodb") return setTargetInfo([]);
    api<TableInfo>("meta/table", { ds, ns, object: target }).then((t) => setTargetInfo(t.columns.map((c) => c.name)), () => setTargetInfo([]));
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps
  const { srcCols, data, previewError } = useMemo<{ srcCols: string[]; data: string[][]; previewError: string }>(() => {
    if (!raw) return { srcCols: [], data: [], previewError: "" };
    if (format !== "csv") {
      let docs: Record<string, unknown>[] = [];
      try {
        docs = format === "ndjson" ? raw.split("\n").filter((l) => l.trim()).slice(0, 50).map((l) => JSON.parse(l)) : (JSON.parse(raw) as Record<string, unknown>[]).slice(0, 50);
      } catch {
        return { srcCols: [], data: [], previewError: "Preview unavailable — file too large, truncated, or not a valid JSON array" };
      }
      const keys = [...new Set(docs.flatMap((x) => Object.keys(x)))];
      return { srcCols: keys, data: docs.map((x) => keys.map((k) => (typeof x[k] === "object" && x[k] !== null ? JSON.stringify(x[k]) : x[k] === undefined || x[k] === null ? "" : String(x[k])))), previewError: "" };
    }
    const rows = parseCsv(raw, sep);
    const cols = rows.length ? (header ? rows[0] : rows[0].map((_, i) => `column_${i + 1}`)) : [];
    return { srcCols: cols, data: header ? rows.slice(1) : rows, previewError: "" };
  }, [raw, sep, header, format]);
  const types = srcCols.map((_, i) => typeEdits[i] ?? guessType(e, data.map((r) => r[i] ?? "")));
  const targetCols = target ? (e === "mongodb" ? srcCols : targetInfo) : srcCols;
  const mapOf = (i: number) => mapping[i] ?? (targetCols.includes(srcCols[i]) ? srcCols[i] : "");
  const ddl = previewError ? "" : (ddlEdited ?? (isSql(e) && !target ? `CREATE TABLE ${qualified(e, ns, newName)}\n(\n${srcCols.map((c, i) => `    ${quoteIdent(e, c)} ${types[i]}`).join(",\n")}\n);\n` : ""));
  const read = (f: File) => {
    setFile(f);
    setTypeEdits({});
    const preview = /\.json$/i.test(f.name) && f.size < 20 << 20 ? f : f.slice(0, 256 * 1024);
    preview.text().then(setRaw);
    if (/\.tsv$/i.test(f.name)) setSep("\t");
  };
  const go = async () => {
    if (!file) return;
    const spec = {
      ds, ns, table: target || newName, createDDL: target ? "" : ddl, format, delimiter: sep, header, emptyNull,
      mapping: srcCols.map((_, i) => ({ source: format === "csv" ? String(i) : srcCols[i], target: target ? mapOf(i) : srcCols[i] })).filter((m) => m.target),
      batch: 500,
      singleTx: single,
    };
    try {
      const r = await upload<{ rows: number; ms: number; error?: string; txOutcome?: "committed" | "rolledback" | "unknown" }>("import", spec, file, `Import ${file.name}`);
      const txNote = r.txOutcome === "committed" ? " — committed" : r.txOutcome === "rolledback" ? " — rolled back" : r.txOutcome === "unknown" ? " — transaction outcome unknown" : "";
      if (r.error) {
        log([{ kind: "error", text: `Import ${file.name}: ${r.error} (${r.rows} rows imported before the error)${txNote}` }]);
        setStatus("Import failed — see Output");
      } else {
        log([{ kind: "info", text: `Import ${file.name}: ${r.rows.toLocaleString()} rows into ${spec.table} in ${r.ms} ms${txNote}` }]);
        setStatus(`Imported ${r.rows.toLocaleString()} rows · ${now()}`);
        closeDialog();
      }
      invalidateTree(ds);
    } catch (err) {
      log([{ kind: "error", text: `Import ${file.name}: ${(err as Error).message}` }]);
      setStatus(`Import ${(err as Error).message}`);
    }
  };
  return (
    <Modal
      open
      onClose={closeDialog}
      width={860}
      title={<span>Import Data from File <span className="font-normal text-muted">· {dsLabel(d)} · {ns.join(".")}</span></span>}
      footer={<><Button onClick={closeDialog}>Cancel</Button><Button variant="primary" disabled={!file || !!previewError || (!target && !newName)} onClick={go}>Import</Button></>}
    >
      <div onDragOver={(ev) => ev.preventDefault()} onDrop={(ev) => { ev.preventDefault(); const f = ev.dataTransfer.files[0]; if (f) read(f); }} className="mb-3 flex items-center gap-3 rounded-md border border-dashed border-line p-3">
        <label className="cursor-pointer"><span className="rounded-md border border-line px-3 py-1 hover:bg-hover">Choose File…</span><input type="file" accept=".csv,.tsv,.json,.ndjson,.jsonl" className="hidden" onChange={(ev) => ev.target.files?.[0] && read(ev.target.files[0])} /></label>
        <span className="text-muted">{file ? `${file.name} · ${human(file.size)} · ${format.toUpperCase()}` : "or drop a CSV / JSON / ndjson file here — it is streamed to the server"}</span>
      </div>
      {file && (
        <>
          {previewError && <div className="mb-3 rounded-md border border-line p-2 text-[12px] text-danger">{previewError}. Import is disabled — use a complete JSON array, ndjson, or a smaller file.</div>}
          <div className="mb-3 grid grid-cols-2 gap-4">
            <div className="flex flex-col gap-2">
              <div className="font-semibold">Source format</div>
              {format === "csv" && (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-muted">Separator</span>
                  <Select value={sep} onChange={(ev) => setSep(ev.target.value)}><option value=",">,</option><option value={"\t"}>Tab</option><option value=";">;</option><option value="|">|</option></Select>
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={header} onChange={(ev) => setHeader(ev.target.checked)} />First row is header</label>
                  <label className="flex items-center gap-1.5"><input type="checkbox" checked={emptyNull} onChange={(ev) => setEmptyNull(ev.target.checked)} />Empty as NULL</label>
                </div>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <div className="font-semibold">Target</div>
              <div className="flex items-center gap-2">
                <Select value={target} onChange={(ev) => setTarget(ev.target.value)}>
                  <option value="">New {e === "mongodb" ? "collection" : "table"}</option>
                  {tables.map((t) => <option key={t} value={t}>{t}</option>)}
                </Select>
                {!target && <Input value={newName} onChange={(ev) => { setNewName(ev.target.value); setDdlEdited(null); }} className="w-48 font-mono" />}
              </div>
            </div>
          </div>
          {isSql(e) && e !== "elasticsearch" && (
            <label className="mb-3 flex items-center gap-2 text-[12px]" title="On MySQL and Oracle, CREATE TABLE commits implicitly; only SQLite, PostgreSQL and SQL Server roll back the whole import.">
              <input type="checkbox" checked={single} onChange={(ev) => setSingle(ev.target.checked)} />
              Run in a single transaction — all rows are rolled back if any row fails
            </label>
          )}
          <div className="mb-2 font-semibold">Column mapping</div>
          <div className="mb-3 max-h-36 overflow-auto rounded-md border border-line">
            {srcCols.map((c, i) => (
              <div key={i} className="flex h-7 items-center gap-3 border-b border-line px-2 last:border-0">
                <span className="w-48 truncate font-mono">{c}</span>
                <span className="text-muted">→</span>
                {target && e !== "mongodb" ? (
                  <Select value={mapOf(i)} onChange={(ev) => setMapping({ ...mapping, [i]: ev.target.value })} className="w-48">
                    <option value="">(skip)</option>
                    {targetCols.map((t) => <option key={t}>{t}</option>)}
                  </Select>
                ) : <span className="font-mono">{c}</span>}
                {isSql(e) && !target ? (
                  <input value={types[i]} onChange={(ev) => { setTypeEdits({ ...typeEdits, [i]: ev.target.value }); setDdlEdited(null); }} title="Detected type (editable)" className="ml-auto h-6 w-40 rounded bg-transparent px-1 text-right font-mono text-[12px] outline-none focus:bg-editor" />
                ) : <span className="ml-auto font-mono text-[12px] text-muted">{e === "mongodb" ? "auto" : types[i]}</span>}
              </div>
            ))}
          </div>
          <div className="mb-1 flex gap-1">
            {(["source", "target", ...(ddl ? ["ddl"] : [])] as const).map((t) => <Button key={t} variant={tab === t ? "primary" : "ghost"} className="h-6 px-2 capitalize" onClick={() => setTab(t as typeof tab)}>{t === "ddl" ? "DDL" : t === "target" ? "mapped data preview" : `${t} preview`}</Button>)}
          </div>
          <div className="h-44 overflow-hidden rounded-md border border-line">
            {tab === "ddl" ? <CodeBox value={ddl} onChange={setDdlEdited} engine={e} height={176} /> : (
              <Grid
                columns={(tab === "source" ? srcCols : targetCols).map((n) => ({ name: n, type: "" }))}
                rowCount={data.length}
                getCell={(r, c) => {
                  if (tab === "source") return data[r][c] ?? null;
                  const si = srcCols.findIndex((_, i) => (target ? mapOf(i) : srcCols[i]) === targetCols[c]);
                  return si < 0 ? null : data[r][si] ?? null;
                }}
              />
            )}
          </div>
        </>
      )}
    </Modal>
  );
}