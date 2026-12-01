import { useState } from "react";
import { upload } from "./ImportDialog";
import { dsLabel, human, isSql, now } from "../lib";
import type { Dialog as DialogState } from "../store";
import { closeDialog, dsById, invalidateTree, log, setStatus } from "../store";
import { Button, Modal } from "../components/ui";

export function RunScriptDialog({ ds, ns }: Extract<DialogState, { kind: "runScript" }>) {
  const d = dsById(ds)!;
  const [file, setFile] = useState<File | null>(null);
  const [onError, setOnError] = useState("stop");
  const [single, setSingle] = useState(false);
  const go = async () => {
    if (!file) return;
    closeDialog();
    try {
      const r = await upload<{ statements: number; errors: { line: number; statement: string; error: string }[] | null; ms: number; error?: string }>("runscript", { ds, ns, onError, singleTx: single }, file, `Run ${file.name}`);
      const errs = r.errors ?? [];
      log([
        { kind: errs.length || r.error ? "warn" : "info", text: `Run ${file.name}: ${r.statements.toLocaleString()} statement(s) in ${r.ms} ms, ${errs.length} error(s)${single ? (errs.length && onError === "stop" ? " — rolled back" : " — committed") : ""}` },
        ...errs.slice(0, 50).map((e) => ({ kind: "error" as const, text: `line ${e.line}: ${e.error}\n  ${e.statement}` })),
        ...(r.error && !errs.length ? [{ kind: "error" as const, text: r.error }] : []),
      ]);
      setStatus(`Run ${file.name} finished · ${now()}`);
      invalidateTree(ds);
    } catch (err) {
      log([{ kind: "error", text: `Run ${file.name}: ${(err as Error).message}` }]);
      setStatus(`Run script ${(err as Error).message}`);
    }
  };
  return (
    <Modal open onClose={closeDialog} width={580} title={<span>Run Script <span className="font-normal text-muted">· {dsLabel(d)} · {ns.join(".")}</span></span>} footer={<><Button onClick={closeDialog}>Cancel</Button><Button variant="primary" disabled={!file} onClick={go}>Run</Button></>}>
      <div onDragOver={(ev) => ev.preventDefault()} onDrop={(ev) => { ev.preventDefault(); setFile(ev.dataTransfer.files[0] ?? null); }} className="mb-4 flex h-24 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line">
        <label className="cursor-pointer"><span className="rounded-md border border-line px-3 py-1 hover:bg-hover">Choose File…</span><input type="file" accept={d.engine === "redis" ? ".redis,.txt" : ".sql,.txt"} className="hidden" onChange={(ev) => setFile(ev.target.files?.[0] ?? null)} /></label>
        <span className="text-muted">{file ? `${file.name} · ${human(file.size)}` : `or drop a ${d.engine === "redis" ? "command" : "SQL"} file here — it is streamed, never fully loaded`}</span>
      </div>
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2"><input type="radio" checked={onError === "stop"} onChange={() => setOnError("stop")} />Stop on error</label>
        <label className="flex items-center gap-2"><input type="radio" checked={onError === "continue"} onChange={() => setOnError("continue")} />Continue on error</label>
        {isSql(d.engine) && <label className="mt-1 flex items-center gap-2"><input type="checkbox" checked={single} onChange={(ev) => setSingle(ev.target.checked)} />Run in a single transaction</label>}
      </div>
      <div className="mt-4 text-[12px] text-muted">To run pasted text, use a Query Console.</div>
    </Modal>
  );
}