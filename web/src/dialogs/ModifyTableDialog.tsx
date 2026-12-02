import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CodeBox } from "../components/CodeBox";
import type { Engine, TableInfo } from "../lib";
import { api, cn, dsLabel, qualified, quoteIdent, sqlLiteral } from "../lib";
import type { Dialog as DialogState } from "../store";
import { closeDialog, dsById, newConsole, runOneOff } from "../store";
import { Button, Input, Modal } from "../components/ui";

type Col = TableInfo["columns"][number] & { orig?: number };

type Idx = { name: string; columns: string; unique: boolean; orig?: number };

type Fk = { name: string; columns: string; refTable: string; refColumns: string; onDelete: string; onUpdate: string; orig?: number };

type Ck = { name: string; expr: string; orig?: number };

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

function colDef(e: Engine, c: Col) {
  if (e === "sqlserver" && c.generated) return `${quoteIdent(e, c.name)} AS (${c.default})`;
  let s = `${quoteIdent(e, c.name)} ${c.type}`;
  if ((e === "postgres" || e === "oracle") && (c.identity === "a" || c.identity === "d")) s += ` GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`;
  else if (e === "postgres" && c.generated) s += ` GENERATED ALWAYS AS (${c.default}) STORED`;
  else if (e === "oracle" && c.generated) s += ` GENERATED ALWAYS AS (${c.default}) VIRTUAL`;
  if (e === "sqlserver" && c.identity) s += " IDENTITY(1,1)";
  const def = c.default && !c.identity && !c.generated ? ` DEFAULT ${c.default}` : "";
  if (e === "oracle") s += def; // Oracle wants DEFAULT before NOT NULL
  if (!c.nullable) s += " NOT NULL";
  if (e !== "oracle") s += def;
  if (e === "mysql" && /auto_increment/i.test(c.extra ?? "")) s += " AUTO_INCREMENT";
  if (e === "mysql" && c.comment) s += ` COMMENT ${sqlLiteral(e, c.comment)}`;
  return s;
}

function fkDef(e: Engine, ns: string[], f: Fk) {
  let s = `CONSTRAINT ${quoteIdent(e, f.name)} FOREIGN KEY (${list(f.columns).map((c) => quoteIdent(e, c)).join(", ")}) REFERENCES ${qualified(e, ns, f.refTable)} (${list(f.refColumns).map((c) => quoteIdent(e, c)).join(", ")})`;
  if (f.onDelete && f.onDelete !== "NO ACTION") s += ` ON DELETE ${f.onDelete}`;
  if (f.onUpdate && f.onUpdate !== "NO ACTION") s += ` ON UPDATE ${f.onUpdate}`;
  return s;
}

const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** SQL Server comments are MS_Description extended properties; value undefined drops it. */
function msComment(ns: string[], table: string, col: string | undefined, value: string | undefined, existed: boolean) {
  const lit = (s: string) => sqlLiteral("sqlserver", s);
  const proc = value === undefined ? "sp_dropextendedproperty" : existed ? "sp_updateextendedproperty" : "sp_addextendedproperty";
  return `EXEC ${proc} 'MS_Description', ${value === undefined ? "" : lit(value) + ", "}'SCHEMA', ${lit(ns[1] || "dbo")}, 'TABLE', ${lit(table)}${col ? `, 'COLUMN', ${lit(col)}` : ""};`;
}

function genTableSQL(e: Engine, ns: string[], table: string | undefined, name: string, orig: TableInfo | null, cols: Col[], idx: Idx[], fks: Fk[], cks: Ck[], opts: Record<string, string>, partition: string): string {
  const q = qualified(e, ns, name);
  const pk = cols.filter((c) => c.pk).map((c) => quoteIdent(e, c.name));
  const tableOpts = e === "mysql" ? [opts.engine && `ENGINE = ${opts.engine}`, opts.charset && `DEFAULT CHARSET = ${opts.charset}`, opts.collation && `COLLATE = ${opts.collation}`, opts.comment && `COMMENT = ${sqlLiteral(e, opts.comment)}`].filter(Boolean).join(" ") : "";
  const createIdx = (i: Idx, tq: string) => `CREATE ${i.unique ? "UNIQUE " : ""}INDEX ${e === "oracle" ? qualified(e, ns, i.name) : quoteIdent(e, i.name)} ON ${tq} (${list(i.columns).map((c) => quoteIdent(e, c)).join(", ")});`;
  const createBody = (tname: string) => {
    const lines = [...cols.map((c) => "    " + colDef(e, c))];
    if (pk.length) lines.push(`    PRIMARY KEY (${pk.join(", ")})`);
    fks.forEach((f) => lines.push("    " + fkDef(e, ns, f)));
    cks.forEach((c) => lines.push(`    ${c.name ? `CONSTRAINT ${quoteIdent(e, c.name)} ` : ""}CHECK (${c.expr})`));
    return `CREATE TABLE ${tname}\n(\n${lines.join(",\n")}\n)${tableOpts ? " " + tableOpts : ""}${partition ? "\n" + partition : ""};`;
  };
  const comments = (tq: string, only?: Col[]) => (e === "sqlserver" ? [
    ...(opts.comment ? [msComment(ns, name, undefined, opts.comment, false)] : []),
    ...(only ?? cols).filter((c) => c.comment).map((c) => msComment(ns, name, c.name, c.comment!, false)),
  ] : e === "postgres" || e === "oracle" ? [
    ...(opts.comment !== (orig?.options.comment ?? "") || !orig ? (opts.comment ? [`COMMENT ON TABLE ${tq} IS ${sqlLiteral(e, opts.comment)};`] : []) : []),
    ...(only ?? cols).filter((c) => c.comment).map((c) => `COMMENT ON COLUMN ${tq}.${quoteIdent(e, c.name)} IS ${sqlLiteral(e, c.comment!)};`),
  ] : []);
  if (!table || !orig) return [createBody(q), ...idx.map((i) => createIdx(i, q)), ...comments(q)].join("\n\n") + "\n";

  const t = qualified(e, ns, table);
  const out: string[] = [];
  const oc = orig.columns;
  const origPk = oc.filter((c) => c.pk).map((c) => quoteIdent(e, c.name));
  const pkChanged = !same(pk, origPk) || cols.some((c) => c.orig !== undefined && c.pk && oc[c.orig].name !== c.name);
  const changed = (c: Col) => c.orig !== undefined && (c.type !== oc[c.orig].type || c.nullable !== oc[c.orig].nullable || (c.default ?? "") !== (oc[c.orig].default ?? "") || (c.comment ?? "") !== (oc[c.orig].comment ?? ""));
  const origIdx = orig.indexes.filter((i) => !i.primary);
  const idxChanged = origIdx.some((o, i) => { const n = idx.find((x) => x.orig === i); return !n || n.name !== o.name || n.unique !== o.unique || n.columns !== o.columns.join(", "); }) || idx.some((i) => i.orig === undefined);
  const fkKey = (f: Fk) => [f.name, f.columns, f.refTable, f.refColumns, f.onDelete, f.onUpdate].join("|");
  const origFks: Fk[] = orig.fks.map((f, i) => ({ name: f.name, columns: f.columns.join(", "), refTable: f.refTable, refColumns: f.refColumns.join(", "), onDelete: f.onDelete ?? "", onUpdate: f.onUpdate ?? "", orig: i }));
  if (e === "sqlite") {
    const fkChanged = origFks.some((o) => { const n = fks.find((x) => x.orig === o.orig); return !n || fkKey(n) !== fkKey(o); }) || fks.some((f) => f.orig === undefined);
    const ckChanged = !same(cks.map((c) => [c.name, c.expr]), orig.checks.map((c) => [c.name, c.expr]));
    // SQLite 3.53+ can set/drop NOT NULL in place; a rebuild would lose STRICT, UNIQUE and other table properties.
    const nullChanges = cols.filter((c) => c.orig !== undefined && c.nullable !== oc[c.orig].nullable);
    const otherChanged = cols.some((c) => c.orig === undefined || c.name !== oc[c.orig!].name || c.type !== oc[c.orig!].type || (c.default ?? "") !== (oc[c.orig!].default ?? "") || (c.comment ?? "") !== (oc[c.orig!].comment ?? ""))
      || oc.some((_, i) => !cols.some((c) => c.orig === i))
      || pkChanged || idxChanged || fkChanged || ckChanged || name !== table;
    if (nullChanges.length && !otherChanged) {
      return nullChanges.map((c) => `ALTER TABLE ${t} ALTER COLUMN ${quoteIdent(e, c.name)} ${c.nullable ? "DROP" : "SET"} NOT NULL;`).join("\n") + "\n";
    }
    const needsRebuild = cols.some(changed) || pkChanged || fkChanged || ckChanged;
    if (needsRebuild) {
      const tmp = quoteIdent(e, `_${name}_new`);
      const kept = cols.filter((c) => c.orig !== undefined);
      return [
        "-- SQLite cannot alter these properties; the table is rebuilt",
        "PRAGMA foreign_keys = OFF;",
        "BEGIN;",
        createBody(tmp),
        `INSERT INTO ${tmp} (${kept.map((c) => quoteIdent(e, c.name)).join(", ")})\nSELECT ${kept.map((c) => quoteIdent(e, oc[c.orig!].name)).join(", ")} FROM ${t};`,
        `DROP TABLE ${t};`,
        `ALTER TABLE ${tmp} RENAME TO ${quoteIdent(e, name)};`,
        ...idx.map((i) => createIdx(i, q)),
        ...orig.triggers.filter((tr) => tr.def).map((tr) => `${tr.def};`),
        "COMMIT;",
        "PRAGMA foreign_keys = ON;",
      ].join("\n") + "\n";
    }
  }
  // Constraints that depend on columns go first.
  origFks.forEach((o) => { const n = fks.find((x) => x.orig === o.orig); if (!n || fkKey(n) !== fkKey(o)) out.push(e === "mysql" ? `ALTER TABLE ${t} DROP FOREIGN KEY ${quoteIdent(e, o.name)};` : `ALTER TABLE ${t} DROP CONSTRAINT ${quoteIdent(e, o.name)};`); });
  orig.checks.forEach((o, i) => { const n = cks.find((x) => x.orig === i); if (!n || n.name !== o.name || n.expr !== o.expr) out.push(e === "mysql" ? `ALTER TABLE ${t} DROP CHECK ${quoteIdent(e, o.name)};` : `ALTER TABLE ${t} DROP CONSTRAINT ${quoteIdent(e, o.name)};`); });
  if (idxChanged) origIdx.forEach((o, i) => { const n = idx.find((x) => x.orig === i); if (!n || n.name !== o.name || n.unique !== o.unique || n.columns !== o.columns.join(", ")) out.push(e === "mysql" || e === "sqlserver" ? `DROP INDEX ${quoteIdent(e, o.name)} ON ${t};` : `DROP INDEX ${qualified(e, ns, o.name)};`); });
  if (pkChanged && origPk.length) out.push(e === "mysql" ? `ALTER TABLE ${t} DROP PRIMARY KEY;` : `ALTER TABLE ${t} DROP CONSTRAINT ${quoteIdent(e, orig.indexes.find((i) => i.primary)?.name ?? table + "_pkey")};`);
  // SQL Server defaults are named constraints (kept in extra); they must go before their column changes.
  const dropDefault = (o: Col) => (e === "sqlserver" && o.extra ? [`ALTER TABLE ${t} DROP CONSTRAINT ${quoteIdent(e, o.extra)};`] : []);
  oc.forEach((o, i) => { if (!cols.some((c) => c.orig === i)) out.push(...dropDefault(o), `ALTER TABLE ${t} DROP COLUMN ${quoteIdent(e, o.name)};`); });
  for (const c of cols) {
    if (c.orig === undefined) { out.push(e === "sqlserver" ? `ALTER TABLE ${t} ADD ${colDef(e, c)};` : e === "oracle" ? `ALTER TABLE ${t} ADD (${colDef(e, c)});` : `ALTER TABLE ${t} ADD COLUMN ${colDef(e, c)};`); continue; }
    const o = oc[c.orig];
    if (c.name !== o.name) out.push(e === "sqlserver" ? `EXEC sp_rename ${sqlLiteral(e, `${ns[1] || "dbo"}.${table}.${o.name}`)}, ${sqlLiteral(e, c.name)}, 'COLUMN';` : `ALTER TABLE ${t} RENAME COLUMN ${quoteIdent(e, o.name)} TO ${quoteIdent(e, c.name)};`);
    if (!changed(c)) continue;
    const qc = quoteIdent(e, c.name);
    if (e === "mysql") out.push(`ALTER TABLE ${t} MODIFY COLUMN ${colDef(e, c)};`);
    else if (e === "sqlserver") {
      if (c.type !== o.type || c.nullable !== o.nullable) out.push(`ALTER TABLE ${t} ALTER COLUMN ${qc} ${c.type} ${c.nullable ? "NULL" : "NOT NULL"};`);
      if ((c.default ?? "") !== (o.default ?? "")) out.push(...dropDefault(o), ...(c.default ? [`ALTER TABLE ${t} ADD DEFAULT ${c.default} FOR ${qc};`] : []));
      if ((c.comment ?? "") !== (o.comment ?? "")) out.push(msComment(ns, name, c.name, c.comment || undefined, !!o.comment));
    } else if (e === "oracle") {
      if (c.type !== o.type) out.push(`ALTER TABLE ${t} MODIFY (${qc} ${c.type});`);
      if (c.nullable !== o.nullable) out.push(`ALTER TABLE ${t} MODIFY (${qc} ${c.nullable ? "NULL" : "NOT NULL"});`);
      if ((c.default ?? "") !== (o.default ?? "")) out.push(`ALTER TABLE ${t} MODIFY (${qc} DEFAULT ${c.default || "NULL"});`);
      if ((c.comment ?? "") !== (o.comment ?? "")) out.push(`COMMENT ON COLUMN ${t}.${qc} IS ${sqlLiteral(e, c.comment ?? "")};`);
    } else {
      if (c.type !== o.type) out.push(`ALTER TABLE ${t} ALTER COLUMN ${qc} TYPE ${c.type};`);
      if (c.nullable !== o.nullable) out.push(`ALTER TABLE ${t} ALTER COLUMN ${qc} ${c.nullable ? "DROP" : "SET"} NOT NULL;`);
      if ((c.default ?? "") !== (o.default ?? "")) out.push(`ALTER TABLE ${t} ALTER COLUMN ${qc} ${c.default ? `SET DEFAULT ${c.default}` : "DROP DEFAULT"};`);
      if ((c.comment ?? "") !== (o.comment ?? "")) out.push(`COMMENT ON COLUMN ${t}.${qc} IS ${sqlLiteral(e, c.comment ?? "")};`);
    }
  }
  if (pkChanged && pk.length) out.push(`ALTER TABLE ${t} ADD PRIMARY KEY (${pk.join(", ")});`);
  if (idxChanged) idx.forEach((i) => { const o = i.orig !== undefined ? origIdx[i.orig] : undefined; if (!o || o.name !== i.name || o.unique !== i.unique || o.columns.join(", ") !== i.columns) out.push(createIdx(i, t)); });
  fks.forEach((f) => { const o = f.orig !== undefined ? origFks[f.orig] : undefined; if (!o || fkKey(o) !== fkKey(f)) out.push(`ALTER TABLE ${t} ADD ${fkDef(e, ns, f)};`); });
  cks.forEach((c, ) => { const o = c.orig !== undefined ? orig.checks[c.orig] : undefined; if (!o || o.name !== c.name || o.expr !== c.expr) out.push(`ALTER TABLE ${t} ADD CONSTRAINT ${quoteIdent(e, c.name)} CHECK (${c.expr});`); });
  if (e === "mysql") {
    const oo = orig.options;
    if ((opts.engine ?? "") !== (oo.engine ?? "")) out.push(`ALTER TABLE ${t} ENGINE = ${opts.engine};`);
    if ((opts.charset ?? "") !== (oo.charset ?? "") || (opts.collation ?? "") !== (oo.collation ?? "")) out.push(`ALTER TABLE ${t} DEFAULT CHARSET = ${opts.charset}${opts.collation ? ` COLLATE = ${opts.collation}` : ""};`);
    if ((opts.comment ?? "") !== (oo.comment ?? "")) out.push(`ALTER TABLE ${t} COMMENT = ${sqlLiteral(e, opts.comment ?? "")};`);
    if (partition !== (orig.partition ?? "")) out.push(partition ? `ALTER TABLE ${t} ${partition};` : `ALTER TABLE ${t} REMOVE PARTITIONING;`);
  }
  if (e === "sqlserver" && (opts.comment ?? "") !== (orig.options.comment ?? "")) out.push(msComment(ns, name, undefined, opts.comment || undefined, !!orig.options.comment));
  if (e === "oracle" && (opts.comment ?? "") !== (orig.options.comment ?? "")) out.push(`COMMENT ON TABLE ${t} IS ${sqlLiteral(e, opts.comment ?? "")};`);
  if (e === "postgres") {
    if ((opts.comment ?? "") !== (orig.options.comment ?? "")) out.push(`COMMENT ON TABLE ${t} IS ${opts.comment ? sqlLiteral(e, opts.comment) : "NULL"};`);
    if (partition !== (orig.partition ?? "")) out.push("-- PostgreSQL cannot change the partitioning of an existing table");
  }
  if (name !== table) out.push(e === "mysql" ? `RENAME TABLE ${t} TO ${q};` : e === "sqlserver" ? `EXEC sp_rename ${sqlLiteral(e, `${ns[1] || "dbo"}.${table}`)}, ${sqlLiteral(e, name)};` : `ALTER TABLE ${t} RENAME TO ${quoteIdent(e, name)};`);
  return out.length ? out.join("\n") + "\n" : "-- No changes\n";
}

const cellInput = "h-6 w-full bg-transparent px-1 outline-none focus:bg-editor";

export function ModifyTableDialog({ ds, ns, table }: Extract<DialogState, { kind: "modify" }>) {
  const d = dsById(ds)!;
  const e = d.engine;
  const [orig, setOrig] = useState<TableInfo | null>(null);
  const [error, setError] = useState("");
  const [name, setName] = useState(table ?? "new_table");
  const [cols, setCols] = useState<Col[]>(table ? [] : [{ name: "id", type: e === "sqlite" ? "INTEGER" : e === "oracle" ? "NUMBER(19)" : "bigint", nullable: false, pk: true, ...(e === "postgres" || e === "oracle" ? { identity: "d" } : e === "sqlserver" ? { identity: "a" } : e === "mysql" ? { extra: "auto_increment" } : {}) }]);
  const [idx, setIdx] = useState<Idx[]>([]);
  const [fks, setFks] = useState<Fk[]>([]);
  const [cks, setCks] = useState<Ck[]>([]);
  const [opts, setOpts] = useState<Record<string, string>>(e === "mysql" && !table ? { engine: "InnoDB", charset: "utf8mb4" } : {});
  const [partition, setPartition] = useState("");
  const [section, setSection] = useState("Columns");
  const [edited, setEdited] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!table) return;
    api<TableInfo>("meta/table", { ds, ns, object: table }).then((t) => {
      setOrig(t);
      setCols(t.columns.map((c, i) => ({ ...c, orig: i })));
      setIdx(t.indexes.filter((i) => !i.primary).map((i, k) => ({ name: i.name, columns: i.columns.join(", "), unique: i.unique, orig: k })));
      setFks(t.fks.map((f, k) => ({ name: f.name, columns: f.columns.join(", "), refTable: f.refTable, refColumns: f.refColumns.join(", "), onDelete: f.onDelete ?? "", onUpdate: f.onUpdate ?? "", orig: k })));
      setCks(t.checks.map((c, k) => ({ ...c, orig: k })));
      setOpts({ ...t.options });
      setPartition(t.partition ?? "");
    }, (err) => setError(err.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const touch = () => setEdited(null);
  const generated = useMemo(() => (table && !orig ? "" : genTableSQL(e, ns, table, name, orig, cols, idx, fks, cks, opts, partition)), [cols, idx, fks, cks, opts, partition, name, orig]); // eslint-disable-line react-hooks/exhaustive-deps
  const sqlText = edited ?? generated;
  const sections = ["Columns", "Indexes", "Foreign Keys", "Checks", ...(e === "sqlite" ? [] : ["Options"]), ...(e === "mysql" || e === "postgres" ? ["Partitioning"] : [])];
  const rules = ["", "CASCADE", "SET NULL", "RESTRICT", "NO ACTION", "SET DEFAULT"];
  const editRow = <T,>(arr: T[], setArr: (v: T[]) => void, i: number, p: Partial<T>) => { setArr(arr.map((x, j) => (j === i ? { ...x, ...p } : x))); touch(); };
  const Del = ({ onClick }: { onClick: () => void }) => <button className="text-muted hover:text-danger" onClick={() => { onClick(); touch(); }}><Trash2 className="size-3.5" /></button>;
  const Th = ({ h }: { h: string[] }) => <thead className="sticky top-0 bg-panel text-left text-muted"><tr>{h.map((x) => <th key={x} className="border-b border-line px-2 py-1 font-normal">{x}</th>)}</tr></thead>;
  return (
    <Modal
      open
      modal={false}
      onClose={closeDialog}
      width={900}
      title={<span>{table ? "Modify Table" : "Create Table"} <span className="font-normal text-muted">· {dsLabel(d)} · {ns.join(".")}</span></span>}
      footer={
        <>
          <Button onClick={() => { newConsole(ds, ns, sqlText); closeDialog(); }}>Open in Console</Button>
          <div className="flex-1" />
          <Button onClick={closeDialog}>Cancel</Button>
          <Button variant="primary" disabled={busy || !sqlText.trim() || sqlText.startsWith("-- No changes")} onClick={async () => { setBusy(true); if (await runOneOff(d, ns, sqlText)) closeDialog(); setBusy(false); }}>Execute</Button>
        </>
      }
    >
      {error && <div className="mb-3 text-danger">{error}</div>}
      <div className="mb-3 flex items-center gap-2">
        <span className="w-14 text-muted">Name</span>
        <Input value={name} onChange={(ev) => { setName(ev.target.value); touch(); }} className="w-72 font-mono" />
      </div>
      <div className="flex h-64 gap-3">
        <div className="w-36 shrink-0 rounded-md border border-line p-1">
          {sections.map((s) => <button key={s} onClick={() => setSection(s)} className={cn("flex h-7 w-full items-center rounded px-2", section === s ? "bg-selected" : "hover:bg-hover")}>{s}</button>)}
        </div>
        <div className="min-w-0 flex-1 overflow-auto rounded-md border border-line text-[12.5px]">
          {section === "Columns" && (
            <table className="w-full">
              <Th h={["Name", "Type", "Not null", "PK", "Default", "Comment", ""]} />
              <tbody>
                {cols.map((c, i) => (
                  <tr key={i} className={cn(c.orig === undefined && "bg-added")}>
                    <td className="px-1"><input value={c.name} onChange={(ev) => editRow(cols, setCols, i, { name: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={c.type} onChange={(ev) => editRow(cols, setCols, i, { type: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-2 text-center"><input type="checkbox" checked={!c.nullable} onChange={(ev) => editRow(cols, setCols, i, { nullable: !ev.target.checked })} /></td>
                    <td className="px-2 text-center"><input type="checkbox" checked={!!c.pk} onChange={(ev) => editRow(cols, setCols, i, { pk: ev.target.checked })} /></td>
                    <td className="px-1"><input value={c.identity ? "identity" : c.default ?? ""} disabled={!!c.identity} onChange={(ev) => editRow(cols, setCols, i, { default: ev.target.value || undefined })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={c.comment ?? ""} disabled={e === "sqlite"} onChange={(ev) => editRow(cols, setCols, i, { comment: ev.target.value || undefined })} className={cellInput} /></td>
                    <td className="px-1"><Del onClick={() => setCols(cols.filter((_, j) => j !== i))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {section === "Indexes" && (
            <table className="w-full">
              <Th h={["Name", "Columns (comma separated)", "Unique", ""]} />
              <tbody>
                {idx.map((x, i) => (
                  <tr key={i} className={cn(x.orig === undefined && "bg-added")}>
                    <td className="px-1"><input value={x.name} onChange={(ev) => editRow(idx, setIdx, i, { name: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={x.columns} onChange={(ev) => editRow(idx, setIdx, i, { columns: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-2 text-center"><input type="checkbox" checked={x.unique} onChange={(ev) => editRow(idx, setIdx, i, { unique: ev.target.checked })} /></td>
                    <td className="px-1"><Del onClick={() => setIdx(idx.filter((_, j) => j !== i))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {section === "Foreign Keys" && (
            <table className="w-full">
              <Th h={["Name", "Columns", "Ref table", "Ref columns", "On delete", "On update", ""]} />
              <tbody>
                {fks.map((x, i) => (
                  <tr key={i} className={cn(x.orig === undefined && "bg-added")}>
                    <td className="px-1"><input value={x.name} onChange={(ev) => editRow(fks, setFks, i, { name: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={x.columns} onChange={(ev) => editRow(fks, setFks, i, { columns: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={x.refTable} onChange={(ev) => editRow(fks, setFks, i, { refTable: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={x.refColumns} onChange={(ev) => editRow(fks, setFks, i, { refColumns: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><select value={x.onDelete} onChange={(ev) => editRow(fks, setFks, i, { onDelete: ev.target.value })} className="h-6 bg-transparent">{rules.map((r) => <option key={r} value={r}>{r || "—"}</option>)}</select></td>
                    <td className="px-1"><select value={x.onUpdate} onChange={(ev) => editRow(fks, setFks, i, { onUpdate: ev.target.value })} className="h-6 bg-transparent">{rules.map((r) => <option key={r} value={r}>{r || "—"}</option>)}</select></td>
                    <td className="px-1"><Del onClick={() => setFks(fks.filter((_, j) => j !== i))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {section === "Checks" && (
            <table className="w-full">
              <Th h={["Name", "Expression", ""]} />
              <tbody>
                {cks.map((x, i) => (
                  <tr key={i} className={cn(x.orig === undefined && "bg-added")}>
                    <td className="w-48 px-1"><input value={x.name} onChange={(ev) => editRow(cks, setCks, i, { name: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><input value={x.expr} onChange={(ev) => editRow(cks, setCks, i, { expr: ev.target.value })} className={cn(cellInput, "font-mono")} /></td>
                    <td className="px-1"><Del onClick={() => setCks(cks.filter((_, j) => j !== i))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {section === "Options" && (
            <div className="grid grid-cols-[120px_1fr] items-center gap-2 p-3">
              {(e === "mysql" ? ["engine", "charset", "collation", "comment"] : ["comment"]).map((k) => (
                <div key={k} className="contents">
                  <span className="text-muted capitalize">{k}</span>
                  <Input value={opts[k] ?? ""} onChange={(ev) => { setOpts({ ...opts, [k]: ev.target.value }); touch(); }} className="font-mono" />
                </div>
              ))}
            </div>
          )}
          {section === "Partitioning" && (
            <div className="p-3">
              <div className="mb-2 text-muted">{e === "mysql" ? "PARTITION BY clause, e.g. PARTITION BY HASH(id) PARTITIONS 4" : "PARTITION BY clause (only when creating a table), e.g. PARTITION BY RANGE (created_at)"}</div>
              <textarea value={partition} onChange={(ev) => { setPartition(ev.target.value); touch(); }} className="h-32 w-full rounded-md border border-line bg-editor p-2 font-mono outline-none focus:border-accent" />
            </div>
          )}
        </div>
      </div>
      {section !== "Options" && section !== "Partitioning" && (
        <Button className="mt-2" onClick={() => {
          if (section === "Columns") setCols([...cols, { name: `column_${cols.length + 1}`, type: { sqlite: "TEXT", sqlserver: "nvarchar(255)", oracle: "VARCHAR2(255)" }[e as string] ?? "varchar(255)", nullable: true }]);
          if (section === "Indexes") setIdx([...idx, { name: `idx_${name}_${idx.length + 1}`, columns: "", unique: false }]);
          if (section === "Foreign Keys") setFks([...fks, { name: `fk_${name}_${fks.length + 1}`, columns: "", refTable: "", refColumns: "", onDelete: "", onUpdate: "" }]);
          if (section === "Checks") setCks([...cks, { name: `chk_${name}_${cks.length + 1}`, expr: "" }]);
          touch();
        }}><Plus className="size-4" />Add</Button>
      )}
      <div className="mt-3 mb-1.5 flex items-center gap-2">
        <span className="font-semibold">Preview</span>
        {edited !== null && <span className="text-[12px] text-muted">edited — <button className="text-accent" onClick={() => setEdited(null)}>reset</button></span>}
      </div>
      <CodeBox value={sqlText} onChange={setEdited} engine={e} height={160} />
    </Modal>
  );
}