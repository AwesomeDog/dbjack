import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CodeBox } from "../components/CodeBox";
import { CopyTableDialog } from "./CopyTableDialog";
import { EngineBadge } from "../Explorer";
import { ExportDialogView } from "./ExportDialog";
import { copyText } from "../components/Grid";
import { ImportDialog } from "./ImportDialog";
import type { LiveTemplate, Result } from "../lib";
import { api, BUILTIN_TEMPLATES, cellFull, cn, colorSolid, dsLabel, engineLabel, isSql, quoteIdent, sqlLiteral } from "../lib";
import { CreateTopicDialog } from "../editors/Kafka";
import { ModifyTableDialog } from "./ModifyTableDialog";
import { RunScriptDialog } from "./RunScriptDialog";
import { SearchEverywhere } from "./SearchEverywhere";
import type { Dialog as DialogState } from "../store";
import { closeDialog, dsById, insertIntoConsole, newConsole, useStore, runOneOff } from "../store";
import { Button, Input, Modal, Select } from "../components/ui";

export function Dialogs() {
  const dialog = useStore((s) => s.dialog);
  const ask = useStore((s) => s.ask);
  const searchOpen = useStore((s) => s.searchOpen);
  return (
    <>
      {dialog && <DialogSwitch dialog={dialog} />}
      {searchOpen && <SearchEverywhere />}
      {ask && (
        <Modal
          open
          width={480}
          title="Confirm"
          onClose={() => { ask.resolve(false); useStore.setState({ ask: null }); }}
          footer={
            <>
              <Button onClick={() => { ask.resolve(false); useStore.setState({ ask: null }); }}>Cancel</Button>
              <Button autoFocus variant="primary" onClick={() => { ask.resolve(true); useStore.setState({ ask: null }); }}>{ask.ok}</Button>
            </>
          }
        >
          <div className="font-mono text-[12.5px] whitespace-pre-wrap">{ask.message}</div>
        </Modal>
      )}
    </>
  );
}

function DialogSwitch({ dialog }: { dialog: DialogState }) {
  switch (dialog.kind) {
    case "datasources": return <DataSourcesDialog initial={dialog.ds} />;
    case "settings": return <SettingsDialog />;
    case "history": return <HistoryDialog />;
    case "statement": return <StatementDialog {...dialog} />;
    case "modify": return <ModifyTableDialog {...dialog} />;
    case "database": return <DatabaseDialog {...dialog} />;
    case "export": return <ExportDialogView {...dialog} />;
    case "import": return <ImportDialog {...dialog} />;
    case "copyTable": return <CopyTableDialog {...dialog} />;
    case "runScript": return <RunScriptDialog {...dialog} />;
    case "kafkaTopic": return <CreateTopicDialog {...dialog} />;
  }
}

function DataSourcesDialog({ initial }: { initial?: string }) {
  const datasources = useStore((s) => s.datasources);
  const [sel, setSel] = useState(initial ?? datasources[0]?.id);
  const [test, setTest] = useState<Record<string, { ok: boolean; message: string; ms: number } | "running">>({});
  const d = datasources.find((x) => x.id === sel);
  const run = async (id: string) => {
    setTest((t) => ({ ...t, [id]: "running" }));
    try {
      const r = await api<{ ok: boolean; message: string; ms: number }>(`datasources/${id}/test`, {});
      setTest((t) => ({ ...t, [id]: r }));
    } catch (e) {
      setTest((t) => ({ ...t, [id]: { ok: false, message: (e as Error).message, ms: 0 } }));
    }
  };
  const t = d ? test[d.id] : undefined;
  return (
    <Modal open onClose={closeDialog} title="Data Sources" width={780} footer={<Button variant="primary" onClick={closeDialog}>Close</Button>}>
      <div className="flex h-96 gap-4">
        <div className="w-56 shrink-0 overflow-auto rounded-md border border-line p-1">
          {datasources.map((x) => (
            <button key={x.id} onClick={() => setSel(x.id)} className={cn("flex h-7 w-full items-center gap-2 rounded px-2 text-left", sel === x.id ? "bg-selected" : "hover:bg-hover")}>
              <EngineBadge engine={x.engine} />
              <span className="truncate">{dsLabel(x)}</span>
              {x.color && <span className="ml-auto size-2 shrink-0 rounded-full" style={{ background: colorSolid[x.color] }} />}
            </button>
          ))}
          {!datasources.length && <div className="p-2 text-muted">None configured.</div>}
        </div>
        {d && (
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-2.5">
              <Field label="Name" value={d.name || <span className="text-muted italic">(empty)</span>} />
              <Field label="Driver" value={engineLabel[d.engine]} />
              <Field label="Host" value={d.host} />
              <Field label="Connection" value={<span className="font-mono text-[12px] break-all">{d.display}</span>} />
              <Field label="Color" value={d.color ? <span className="inline-flex items-center gap-1.5"><span className="size-3 rounded-full" style={{ background: colorSolid[d.color] }} />{d.color}</span> : <span className="text-muted">none</span>} />
              <Field label="Source" value={d.source || "—"} />
              <Field label="ID" value={<span className="font-mono">{d.id}</span>} />
            </div>
            <div className="flex items-center gap-3">
              <Button onClick={() => run(d.id)} disabled={t === "running"}>{t === "running" ? "Testing…" : "Test Connection"}</Button>
              {t && t !== "running" && <span className={cn("min-w-0 break-words", t.ok ? "text-ok" : "text-danger")}>{t.ok ? "✓ Succeeded" : "✗ Failed"} · {t.ms} ms · {t.message}</span>}
            </div>
            <div className="mt-auto rounded-md bg-hover/60 p-3 text-[12px] text-muted">
              Data sources are read-only here. They come from the config file, command-line URIs and <span className="font-mono">DBJACK_DATASOURCE[_NAME]</span> environment variables; restart dbjack to apply changes. Credentials never leave the server.
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

const Field = ({ label, value }: { label: string; value: ReactNode }) => (
  <>
    <div className="text-muted">{label}</div>
    <div className="min-w-0">{value}</div>
  </>
);

function SettingsDialog() {
  const settings = useStore((s) => s.settings);
  const custom = useStore((s) => s.customTemplates);
  const shells = useStore((s) => s.shells);
  const defaultShell = useStore((s) => s.shells.find((x) => x.path === s.defaultShell));
  const set = (p: Partial<typeof settings>) => useStore.setState({ settings: { ...settings, ...p } });
  const [draft, setDraft] = useState<LiveTemplate>({ engine: "sql", abbr: "", description: "", text: "" });
  return (
    <Modal open onClose={closeDialog} title="Settings" width={700} footer={<Button variant="primary" onClick={closeDialog}>Close</Button>}>
      <div className="mb-4 text-[12px] text-muted">Stored in this browser only.</div>
      <div className="grid grid-cols-[180px_1fr] items-center gap-x-4 gap-y-3">
        <div>Theme</div>
        <div className="flex gap-1">
          {(["light", "darcula"] as const).map((t) => <Button key={t} variant={settings.theme === t ? "primary" : "default"} onClick={() => set({ theme: t })}>{t === "light" ? "Light" : "Darcula"}</Button>)}
        </div>
        <div>Limit page size to</div>
        <Input type="number" min={1} value={settings.pageSize} onChange={(e) => set({ pageSize: Math.max(1, Number(e.target.value) || 500) })} className="w-32" />
        <div>Confirm statement execution</div>
        <Select value={settings.confirm} onChange={(e) => set({ confirm: e.target.value as typeof settings.confirm })} className="w-80">
          <option value="dangerous">Dangerous statements only (DELETE/UPDATE without WHERE, DROP, TRUNCATE)</option>
          <option value="always">All modifying statements</option>
          <option value="never">Never</option>
        </Select>
        <div>Terminal shell path</div>
        <Select value={settings.shell ?? ""} onChange={(e) => set({ shell: e.target.value || undefined })} className="w-80">
          <option value="">Default{defaultShell ? ` (${defaultShell.name})` : ""}</option>
          {shells.map((s) => <option key={s.path} value={s.path}>{s.name} — {s.path}</option>)}
        </Select>
      </div>
      <div className="mt-6 mb-2 font-semibold">Live Templates</div>
      <div className="max-h-48 overflow-auto rounded-md border border-line">
        {[...custom.map((t, i) => ({ t, i })), ...BUILTIN_TEMPLATES.map((t) => ({ t, i: -1 }))].map(({ t, i }, k) => (
          <div key={k} className="flex h-7 items-center gap-3 border-b border-line px-2 last:border-0">
            <span className="w-16 shrink-0 text-[11px] text-muted">{t.engine}</span>
            <span className="w-20 shrink-0 font-mono">{t.abbr}</span>
            <span className="min-w-0 flex-1 truncate">{t.description}</span>
            {i >= 0 ? <button className="text-muted hover:text-danger" onClick={() => useStore.setState({ customTemplates: custom.filter((_, j) => j !== i) })}><Trash2 className="size-3.5" /></button> : <span className="text-[11px] text-muted">built-in</span>}
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        <Select value={draft.engine} onChange={(e) => setDraft({ ...draft, engine: e.target.value as LiveTemplate["engine"] })} className="h-7">
          {["sql", "mysql", "postgres", "sqlite", "sqlserver", "oracle", "elasticsearch", "mongodb", "redis"].map((x) => <option key={x}>{x}</option>)}
        </Select>
        <Input placeholder="abbr" value={draft.abbr} onChange={(e) => setDraft({ ...draft, abbr: e.target.value })} className="w-24 font-mono" />
        <Input placeholder="description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} className="w-40" />
        <Input placeholder="SELECT * FROM $table$" value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} className="flex-1 font-mono" />
        <Button disabled={!draft.abbr || !draft.text} onClick={() => { useStore.setState({ customTemplates: [...custom, draft] }); setDraft({ ...draft, abbr: "", description: "", text: "" }); }}><Plus className="size-4" />Add</Button>
      </div>
      <div className="mt-2 text-[12px] text-muted">Type the abbreviation in a console and pick it from completion (Tab / Enter); fill <span className="font-mono">$variables$</span> one by one with Tab.</div>
    </Modal>
  );
}

function HistoryDialog() {
  const history = useStore((s) => s.history);
  const active = useStore((s) => s.tabs.find((t) => t.id === s.activeId));
  const [q, setQ] = useState("");
  const [all, setAll] = useState(!active);
  const items = history.filter((h) => (all || h.ds === active?.ds) && h.text.toLowerCase().includes(q.toLowerCase()));
  return (
    <Modal open onClose={closeDialog} title="Query History" width={760}>
      <div className="mb-2 flex items-center gap-3">
        <Input autoFocus placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="flex shrink-0 items-center gap-1.5"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />All data sources</label>
        <Button onClick={() => useStore.setState({ history: [] })}>Clear</Button>
      </div>
      <div className="h-96 overflow-auto rounded-md border border-line">
        {!items.length && <div className="p-4 text-muted">No queries yet. Executed statements are kept per data source in this browser.</div>}
        {items.map((h, i) => {
          const d = dsById(h.ds);
          return (
            <div key={i} className="group flex gap-3 border-b border-line px-3 py-2 last:border-0 hover:bg-hover">
              <div className="w-28 shrink-0 text-[11px] text-muted">
                <div>{new Date(h.time).toLocaleString([], { hour12: false })}</div>
                <div className="truncate">{d ? dsLabel(d) : h.ds}</div>
              </div>
              <pre className="max-h-24 min-w-0 flex-1 overflow-hidden font-mono text-[12px] whitespace-pre-wrap">{h.text.slice(0, 600)}</pre>
              <div className="flex shrink-0 flex-col gap-1 opacity-0 group-hover:opacity-100">
                <Button onClick={() => { insertIntoConsole(h.ds, h.text + (d && isSql(d.engine) && !h.text.trim().endsWith(";") ? ";" : "")); closeDialog(); }}>Insert</Button>
                <Button onClick={() => { newConsole(h.ds, h.ns, h.text); closeDialog(); }}>New Console</Button>
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

function StatementDialog({ title, ds, ns, sql, confirmName, note, readOnly }: Extract<DialogState, { kind: "statement" }>) {
  const d = dsById(ds)!;
  const [text, setText] = useState(sql);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const danger = /^\s*(drop|truncate|del|flushdb|delete)|dropDatabase|\.drop\(/im.test(text);
  const blocked = !!confirmName && typed !== confirmName;
  return (
    <Modal
      open
      onClose={closeDialog}
      title={title}
      width={640}
      footer={
        <>
          <Button onClick={() => copyText(text, "statement")}>Copy</Button>
          <Button onClick={() => { newConsole(ds, ns, text); closeDialog(); }}>Open in Console</Button>
          <div className="flex-1" />
          <Button onClick={closeDialog}>Cancel</Button>
          {!readOnly && <Button variant={danger ? "danger" : "primary"} disabled={blocked || busy} onClick={async () => { setBusy(true); if (await runOneOff(d, ns, text)) closeDialog(); setBusy(false); }}>Execute</Button>}
        </>
      }
    >
      {note && <div className="mb-3 rounded-md bg-hover/60 p-2.5 text-[12px] text-muted">{note}</div>}
      <CodeBox value={text} onChange={setText} engine={d.engine} height={180} />
      {confirmName && (
        <div className="mt-3">
          <div className="mb-1.5">This removes everything in <b className="font-mono">{confirmName}</b>. Type <b className="font-mono">{confirmName}</b> to confirm:</div>
          <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} className="font-mono" />
        </div>
      )}
    </Modal>
  );
}

type NsProps = { name: string; charset: string; collation: string; owner: string; comment: string };

/** Create / Modify Database, Schema and (MongoDB) Collection: same fields for both, non-modal, editable preview. */
function DatabaseDialog({ ds, ns, target, name: orig }: Extract<DialogState, { kind: "database" }>) {
  const d = dsById(ds)!;
  const e = d.engine;
  const empty: NsProps = { name: orig ?? "", charset: "", collation: "", owner: "", comment: "" };
  const [f, setF] = useState<NsProps>(empty);
  const [o, setO] = useState<NsProps | null>(orig ? null : empty);
  const [error, setError] = useState("");
  const [edited, setEdited] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!orig) return;
    const lit = sqlLiteral(e, orig);
    const q = e === "mysql" ? `SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit}`
      : e === "sqlserver" ? (target === "database" ? `SELECT '', collation_name FROM sys.databases WHERE name = ${lit}` : `SELECT USER_NAME(principal_id), '' FROM sys.schemas WHERE name = ${lit}`)
      : target === "database" ? `SELECT pg_get_userbyid(datdba), coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = ${lit}`
      : `SELECT pg_get_userbyid(nspowner), coalesce(obj_description(oid, 'pg_namespace'), '') FROM pg_namespace WHERE nspname = ${lit}`;
    api<{ results: Result[] }>("exec", { session: "", ds, ns, tx: "auto", text: q, mode: "all", pageSize: 1, onError: "stop", cursor: 0, selFrom: 0, selTo: 0 }).then((r) => {
      const res = r.results[0];
      if (res?.error) return setError(res.error);
      const [a, b] = (res?.rows?.[0] ?? []).map((v) => (v === null ? "" : cellFull(v)));
      const p = e === "mysql" || (e === "sqlserver" && target === "database") ? { ...empty, charset: a ?? "", collation: b ?? "" } : { ...empty, owner: a ?? "", comment: b ?? "" };
      setO(p);
      setF(p);
    }, (err) => setError((err as Error).message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const generated = useMemo(() => {
    if (!o) return "";
    const q = (s: string) => quoteIdent(e, s);
    if (e === "mongodb") return target === "database" ? `use ${f.name}\ndb.createCollection("new_collection")\n` : `db.createCollection(${JSON.stringify(f.name)})\n`;
    const out: string[] = [];
    if (e === "oracle") {
      // An Oracle schema is a user.
      out.push(`CREATE USER ${q(f.name)} IDENTIFIED BY "change_me";`, `GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE TO ${q(f.name)};`, `ALTER USER ${q(f.name)} QUOTA UNLIMITED ON USERS;`);
    } else if (e === "sqlserver" && target === "database") {
      if (!orig) out.push(`CREATE DATABASE ${q(f.name)}${f.collation ? ` COLLATE ${f.collation}` : ""};`);
      else {
        if (f.collation && f.collation !== o.collation) out.push(`ALTER DATABASE ${q(orig)} COLLATE ${f.collation};`);
        if (f.name && f.name !== orig) out.push(`ALTER DATABASE ${q(orig)} MODIFY NAME = ${q(f.name)};`);
      }
    } else if (e === "sqlserver") {
      if (!orig) out.push(`CREATE SCHEMA ${q(f.name)}${f.owner ? ` AUTHORIZATION ${q(f.owner)}` : ""};`);
      else if (f.owner && f.owner !== o.owner) out.push(`ALTER AUTHORIZATION ON SCHEMA::${q(orig)} TO ${q(f.owner)};`);
    } else if (e === "mysql") {
      const opts = [f.charset && `CHARACTER SET ${f.charset}`, f.collation && `COLLATE ${f.collation}`].filter(Boolean).join(" ");
      if (!orig) out.push(`CREATE DATABASE ${q(f.name)}${opts ? " " + opts : ""};`);
      else if (opts && (f.charset !== o.charset || f.collation !== o.collation)) out.push(`ALTER DATABASE ${q(orig)} ${opts};`);
    } else {
      const kw = target === "schema" ? "SCHEMA" : "DATABASE";
      if (!orig) {
        out.push(target === "schema" ? `CREATE SCHEMA ${q(f.name)}${f.owner ? ` AUTHORIZATION ${q(f.owner)}` : ""};` : `CREATE DATABASE ${q(f.name)}${f.owner ? ` OWNER ${q(f.owner)}` : ""};`);
        if (f.comment) out.push(`COMMENT ON ${kw} ${q(f.name)} IS ${sqlLiteral(e, f.comment)};`);
      } else {
        if (f.comment !== o.comment) out.push(`COMMENT ON ${kw} ${q(orig)} IS ${f.comment ? sqlLiteral(e, f.comment) : "NULL"};`);
        if (f.owner && f.owner !== o.owner) out.push(`ALTER ${kw} ${q(orig)} OWNER TO ${q(f.owner)};`);
        if (f.name && f.name !== orig) out.push(`ALTER ${kw} ${q(orig)} RENAME TO ${q(f.name)};`);
      }
    }
    return out.length ? out.join("\n") + "\n" : "-- No changes\n";
  }, [f, o]); // eslint-disable-line react-hooks/exhaustive-deps
  const text = edited ?? generated;
  const set = (p: Partial<NsProps>) => { setF({ ...f, ...p }); setEdited(null); };
  const what = { database: "Database", schema: "Schema", collection: "Collection" }[target];
  const fields: [keyof NsProps, string][] = e === "mongodb" || e === "oracle" ? [["name", "Name"]] : e === "sqlserver" ? (target === "database" ? [["name", "Name"], ["collation", "Collation"]] : [["name", "Name"], ["owner", "Owner"]]) : e === "mysql" ? [["name", "Name"], ["charset", "Charset"], ["collation", "Collation"]] : [["name", "Name"], ["owner", "Owner"], ["comment", "Comment"]];
  return (
    <Modal
      open
      modal={false}
      onClose={closeDialog}
      width={640}
      title={<span>{orig ? "Modify" : "Create"} {what} <span className="font-normal text-muted">· {dsLabel(d)}{ns.length ? " · " + ns.join(".") : ""}</span></span>}
      footer={
        <>
          <Button onClick={() => { newConsole(ds, ns.length ? ns : undefined, text); closeDialog(); }}>Open in Console</Button>
          <div className="flex-1" />
          <Button onClick={closeDialog}>Cancel</Button>
          <Button variant="primary" disabled={busy || !f.name || !text.trim() || text.startsWith("-- No changes")} onClick={async () => { setBusy(true); if (await runOneOff(d, ns, text)) closeDialog(); setBusy(false); }}>Execute</Button>
        </>
      }
    >
      {error && <div className="mb-3 text-danger">{error}</div>}
      <div className="mb-3 grid grid-cols-[90px_1fr] items-center gap-x-3 gap-y-2">
        {fields.map(([k, label]) => (
          <Field key={k} label={label} value={<Input value={f[k]} disabled={!o || (k === "name" && !!orig && (e === "mysql" || (e === "sqlserver" && target === "schema")))} onChange={(ev) => set({ [k]: ev.target.value })} className="font-mono" />} />
        ))}
      </div>
      {e === "mongodb" && target === "database" && <div className="mb-2 text-[12px] text-muted">MongoDB creates a database together with its first collection.</div>}
      <CodeBox value={text} onChange={setEdited} engine={e} height={140} />
    </Modal>
  );
}