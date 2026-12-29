import {
  Braces, ChevronDown, ChevronRight, CircleCheck, Clock, Columns3, Database, Eye, Folder, Hash, KeyRound, Layers, ListTree,
  LoaderCircle, Minus, Plus, Radio, RefreshCw, Settings2, SlidersHorizontal, SquareFunction, Table2, Users, Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyText } from "./components/Grid";
import type { DataSource, Engine, NodeKind, TableInfo, TreeNode } from "./lib";
import { api, cn, colorSolid, colorTint, dbSchemas, dsLabel, isSql, qualified, quoteIdent, readOnly, sqlLiteral } from "./lib";
import type { RedisScan } from "./store";
import {
  defaultNS, insertIntoConsole, invalidateTree, loadChildren, newConsole, nodeKey, openDialog, openTab, scanRedis, setStatus, useStore,
} from "./store";
import { insertTemplate } from "./editors/Console";
import { KafkaMenu } from "./editors/Kafka";
import { CM, DM, IconButton, Input } from "./components/ui";

const ENGINE_BADGE: Record<Engine, [string, string]> = {
  mysql: ["My", "#00758f"],
  postgres: ["Pg", "#336791"],
  sqlite: ["Sq", "#0f80cc"],
  sqlserver: ["Ms", "#a91d22"],
  oracle: ["Or", "#c74634"],
  elasticsearch: ["Es", "#00a9a5"],
  mongodb: ["Mg", "#13aa52"],
  redis: ["Rd", "#d82c20"],
  kafka: ["Kf", "#6b6b6b"],
};

export function EngineBadge({ engine, className }: { engine: Engine; className?: string }) {
  const [t, bg] = ENGINE_BADGE[engine];
  return <span style={{ background: bg }} className={cn("inline-flex h-4 w-5 shrink-0 items-center justify-center rounded-[3px] text-[9px] font-bold text-white", className)}>{t}</span>;
}

const REDIS_BADGE: Record<string, string> = { string: "S", hash: "H", list: "L", set: "E", zset: "Z", stream: "X" };

function NodeIcon({ n, engine }: { n: TreeNode; engine: Engine }) {
  const cls = "size-4 shrink-0";
  switch (n.kind) {
    case "datasource": return <EngineBadge engine={engine} />;
    case "database": case "redisdb": return <Database className={cn(cls, "text-muted")} />;
    case "schema": return <Layers className={cn(cls, "text-muted")} />;
    case "folder": case "prefix": return <Folder className={cn(cls, "text-[#d9a343]")} />;
    case "table": return <Table2 className={cn(cls, "text-[#548af7]")} />;
    case "collection": return <Table2 className={cn(cls, "text-[#5fb865]")} />;
    case "view": return <Eye className={cn(cls, "text-[#548af7]")} />;
    case "matview": return <Eye className={cn(cls, "text-[#5fb865]")} />;
    case "routine": return <SquareFunction className={cn(cls, "text-[#c77dbb]")} />;
    case "trigger": return <Zap className={cn(cls, "text-[#e6b450]")} />;
    case "event": return <Clock className={cn(cls, "text-muted")} />;
    case "sequence": return <Hash className={cn(cls, "text-muted")} />;
    case "type": return <Braces className={cn(cls, "text-muted")} />;
    case "column": return <Columns3 className={cn(cls, "text-muted")} />;
    case "index": return <ListTree className={cn(cls, "text-muted")} />;
    case "key": return <KeyRound className={cn(cls, "text-[#e6b450]")} />;
    case "fk": return <KeyRound className={cn(cls, "text-[#548af7]")} />;
    case "check": return <CircleCheck className={cn(cls, "text-muted")} />;
    case "rediskey": return <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-[3px] bg-[#d82c20]/80 text-[9px] font-bold text-white">{REDIS_BADGE[n.detail ?? ""] ?? "?"}</span>;
    case "more": return <RefreshCw className={cn(cls, "text-accent")} />;
    case "topic": return <Radio className={cn(cls, "text-[#548af7]")} />;
    case "group": return <Users className={cn(cls, "text-muted")} />;
  }
}

const DATA_KINDS: NodeKind[] = ["table", "view", "matview", "collection", "rediskey", "topic", "group"];
const DDL_KINDS: NodeKind[] = ["table", "view", "matview", "routine", "trigger", "event", "sequence", "type"];

interface Row {
  n: TreeNode;
  id: string;
  depth: number;
  d: DataSource;
  loading?: boolean;
  error?: string;
}

const rowId = (ds: string, n: TreeNode) => nodeKey(ds, n) + (n.kind === "folder" || n.kind === "prefix" || n.kind === "more" ? "\u0001" + n.name : "");

/** Groups scanned keys into a prefix tree by separator. */
function redisTree(db: string, scan: RedisScan | undefined, sep: string): TreeNode[] {
  if (!scan) return [];
  const root: TreeNode[] = [];
  for (const k of [...scan.keys].sort((a, b) => a.key.localeCompare(b.key))) {
    const parts = sep ? k.key.split(sep) : [k.key];
    let level = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const prefix = parts.slice(0, i + 1).join(sep) + sep;
      let p = level.find((n) => n.kind === "prefix" && n.object === prefix);
      if (!p) {
        p = { kind: "prefix", name: parts[i] + sep, ns: [db], object: prefix, children: [] };
        level.push(p);
      }
      level = p.children!;
    }
    level.push({ kind: "rediskey", name: parts[parts.length - 1] || k.key, ns: [db], object: k.key, detail: k.type, leaf: true, hover: `${k.type} · TTL ${k.ttl < 0 ? "none" : k.ttl + "s"}` });
  }
  const count = (n: TreeNode): number => (n.kind === "rediskey" ? 1 : (n.children ?? []).reduce((s, x) => s + count(x), 0));
  const label = (ns: TreeNode[]) => ns.forEach((n) => { if (n.kind === "prefix") { n.detail = String(count(n)); label(n.children!); } });
  label(root);
  if (scan.cursor !== "0" || scan.loading) root.push({ kind: "more", name: scan.loading ? "Scanning…" : `Continue Scanning (${scan.keys.length} keys so far)`, ns: [db], leaf: true });
  return root;
}

export function Explorer() {
  const datasources = useStore((s) => s.datasources);
  const expanded = useStore((s) => s.expanded);
  const tree = useStore((s) => s.tree);
  const redisScans = useStore((s) => s.redisScan);
  const separator = useStore((s) => s.separator);
  const selected = useStore((s) => s.selected);
  const dsError = useStore((s) => s.dsError);
  const [query, setQuery] = useState("");
  const [menuNode, setMenuNode] = useState<Row | null>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  const childrenOf = (r: { n: TreeNode; d: DataSource }): { kids?: TreeNode[]; loading?: boolean; error?: string } => {
    const { n, d } = r;
    if (n.kind === "folder" || n.kind === "prefix") return { kids: n.children ?? [] };
    if (n.kind === "redisdb") {
      const scan = redisScans[`${d.id}/${n.ns[0]}`];
      return { kids: redisTree(n.ns[0], scan, separator), loading: !scan, error: scan?.error };
    }
    if (n.leaf) return {};
    const c = tree[nodeKey(d.id, n)];
    if (c === "loading" || c === undefined) return { loading: true };
    if (!Array.isArray(c)) return { error: c.error };
    return { kids: c };
  };

  const roots: Row[] = datasources.map((d) => {
    const n: TreeNode = { kind: "datasource", name: dsLabel(d), detail: d.name ? d.host : undefined, ns: [], hover: `${d.display}\nSource: ${d.source}` };
    return { d, depth: 0, n, id: rowId(d.id, n) };
  });

  const { rows, missing } = useMemo(() => {
    const out: Row[] = [];
    const missing: Row[] = [];
    const q = query.toLowerCase();
    const matches = (r: { n: TreeNode; d: DataSource }): boolean => r.n.name.toLowerCase().includes(q) || (childrenOf(r).kids ?? []).some((k) => matches({ n: k, d: r.d }));
    const walk = (r: Row) => {
      if (q && !matches(r)) return;
      const open = q ? true : expanded[r.id];
      const c = open ? childrenOf(r) : {};
      out.push({ ...r, loading: open && c.loading, error: open ? c.error : undefined });
      if (open && c.loading && !q) missing.push(r);
      if (open && c.kids) for (const k of c.kids) walk({ n: k, depth: r.depth + 1, d: r.d, id: rowId(r.d.id, k) });
    };
    roots.forEach(walk);
    return { rows: out, missing };
  }, [datasources, tree, redisScans, expanded, query, separator]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    for (const r of missing) {
      if (r.n.kind === "redisdb") {
        if (!redisScans[`${r.d.id}/${r.n.ns[0]}`]) scanRedis(r.d.id, r.n.ns[0]);
      } else if (tree[nodeKey(r.d.id, r.n)] === undefined) loadChildren(r.d.id, r.n);
    }
  }, [missing]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (r: Row, open?: boolean) => {
    if (r.n.leaf) return;
    useStore.setState((s) => ({ expanded: { ...s.expanded, [r.id]: open ?? !s.expanded[r.id] } }));
  };

  const activate = (r: Row) => {
    const { n, d } = r;
    if (n.kind === "more") return scanRedis(d.id, n.ns[0]);
    if (DATA_KINDS.includes(n.kind)) openTab({ kind: "data", ds: d.id, ns: n.ns, object: n.object!, objectKind: n.kind });
    else if (DDL_KINDS.includes(n.kind) && d.engine !== "mongodb") openTab({ kind: "ddl", ds: d.id, ns: n.ns, object: n.object!, objectKind: n.kind });
    else toggle(r);
  };

  const select = (r: Row, e: React.MouseEvent) => {
    useStore.setState((s) => ({ selected: e.metaKey || e.ctrlKey ? (s.selected.includes(r.id) ? s.selected.filter((x) => x !== r.id) : [...s.selected, r.id]) : [r.id] }));
  };

  const refresh = (ds?: string) => {
    for (const d of datasources) {
      if (ds && d.id !== ds) continue;
      invalidateTree(d.id);
      useStore.setState((s) => ({ redisScan: Object.fromEntries(Object.entries(s.redisScan).filter(([k]) => !k.startsWith(d.id + "/"))) }));
    }
    setStatus("Metadata refreshed");
  };

  /** Refreshes one node: folders, prefixes and leaves reload the nearest container above them. */
  const refreshNode = (row: Row) => {
    let i = rows.findIndex((x) => x.id === row.id);
    if (i < 0) return refresh(row.d.id);
    let r = rows[i];
    while (r.n.kind !== "datasource" && r.n.kind !== "redisdb" && (r.n.leaf || r.n.kind === "folder" || r.n.kind === "prefix")) {
      const depth = r.depth;
      while (i > 0 && rows[i].depth >= depth) i--;
      r = rows[i];
    }
    if (r.n.kind === "datasource") return refresh(r.d.id);
    if (r.n.kind === "redisdb") scanRedis(r.d.id, r.n.ns[0], true);
    else loadChildren(r.d.id, r.n, true);
    useStore.setState((s) => ({ names: Object.fromEntries(Object.entries(s.names).filter(([k]) => k !== r.d.id)) }));
    setStatus(`Refreshed ${r.n.name}`);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const i = rows.findIndex((r) => r.id === selected[selected.length - 1]);
    const cur = rows[i];
    const go = (j: number) => { const r = rows[Math.max(0, Math.min(rows.length - 1, j))]; if (r) useStore.setState({ selected: [r.id] }); };
    if (e.key === "ArrowDown") { e.preventDefault(); go(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); go(i - 1); }
    else if (e.key === "ArrowRight" && cur) toggle(cur, true);
    else if (e.key === "ArrowLeft" && cur) toggle(cur, false);
    else if ((e.key === "Enter" || e.key === "F4") && cur) activate(cur);
    else if (e.key === "Escape") setQuery("");
    else if (e.key === "Backspace") setQuery((q) => q.slice(0, -1));
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) setQuery((q) => q + e.key);
  };

  const anyRedis = datasources.some((d) => d.engine === "redis");

  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-line px-2">
        <span className="flex-1 truncate font-semibold">Database Explorer</span>
        <DM.Root>
          <DM.Trigger asChild><IconButton title="New"><Plus /></IconButton></DM.Trigger>
          <DM.Content>
            <DM.Label>New Query Console</DM.Label>
            {datasources.filter((d) => d.engine !== "kafka").map((d) => <DM.Item key={d.id} onSelect={() => newConsole(d.id)}><EngineBadge engine={d.engine} />{dsLabel(d)}</DM.Item>)}
          </DM.Content>
        </DM.Root>
        <IconButton title="Refresh all" onClick={() => refresh()}><RefreshCw /></IconButton>
        <IconButton title="Data Sources" onClick={() => openDialog({ kind: "datasources" })}><Settings2 /></IconButton>
        <IconButton title="Collapse All" onClick={() => useStore.setState({ expanded: {} })}><Minus /></IconButton>
        {anyRedis && (
          <DM.Root>
            <DM.Trigger asChild><IconButton title="View Options"><SlidersHorizontal /></IconButton></DM.Trigger>
            <DM.Content align="end">
              <DM.Label>Redis key separator</DM.Label>
              <div className="px-2 pb-1">
                <Input value={separator} onChange={(e) => useStore.setState({ separator: e.target.value })} onKeyDown={(e) => e.stopPropagation()} className="h-6 w-40 font-mono" />
              </div>
            </DM.Content>
          </DM.Root>
        )}
      </div>
      {query && (
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line bg-editor px-2">
          <span className="text-muted">Search for:</span>
          <span className="font-mono text-accent">{query}</span>
          <span className="ml-auto text-[11px] text-muted">loaded nodes only · Esc to clear</span>
        </div>
      )}
      <CM.Root onOpenChange={(o) => !o && setMenuNode(null)}>
        <CM.Trigger asChild>
          <div ref={treeRef} tabIndex={0} onKeyDown={onKey} className="min-h-0 flex-1 overflow-auto py-1 outline-none select-none">
            {dsError && <div className="p-3 text-danger">Failed to load data sources: {dsError}</div>}
            {!datasources.length && !dsError && (
              <div className="p-4 text-[12px] leading-5 text-muted">
                No data sources. Start dbjack with URIs, e.g.
                <pre className="mt-1 font-mono whitespace-pre-wrap text-fg">dbjack file:./app.db mysql://root@127.0.0.1:3306/app</pre>
                or set <span className="font-mono">DBJACK_DATASOURCE_&lt;NAME&gt;</span>, or list them in <span className="font-mono">dbjack.yaml</span>.
              </div>
            )}
            {rows.map((r) => {
              const isOpen = query ? true : expanded[r.id];
              const isSel = selected.includes(r.id);
              return (
                <div key={r.id}>
                  <div
                    title={r.n.hover}
                    onMouseDown={(e) => { treeRef.current?.focus(); if (e.button === 0) select(r, e); }}
                    onContextMenu={() => { setMenuNode(r); if (!selected.includes(r.id)) useStore.setState({ selected: [r.id] }); }}
                    onDoubleClick={() => activate(r)}
                    onClick={() => r.n.kind === "more" && activate(r)}
                    style={{ paddingLeft: 6 + r.depth * 16, background: !isSel && r.d.color ? colorTint[r.d.color] : undefined }}
                    className={cn("flex h-6 cursor-default items-center gap-1.5 pr-2 whitespace-nowrap", isSel ? "bg-selected" : "hover:bg-hover")}
                  >
                    <span className="flex w-3 shrink-0 justify-center text-muted" onMouseDown={(e) => { e.stopPropagation(); toggle(r); }}>
                      {!r.n.leaf && (r.loading ? <LoaderCircle className="size-3 animate-spin" /> : isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />)}
                    </span>
                    <NodeIcon n={r.n} engine={r.d.engine} />
                    <span className={cn("truncate", r.n.kind === "datasource" && "font-medium", r.n.kind === "more" && "text-accent")}>
                      <Highlight text={r.n.name} q={query} />
                    </span>
                    {r.n.kind === "datasource" && r.d.color && <span className="size-2 shrink-0 rounded-full" style={{ background: colorSolid[r.d.color] }} />}
                    {r.n.detail && r.n.kind !== "rediskey" && <span className="truncate text-[12px] text-muted">{r.n.detail}</span>}
                  </div>
                  {r.error && <div style={{ paddingLeft: 26 + r.depth * 16 }} className="py-0.5 pr-2 text-[12px] break-words text-danger">{r.error}</div>}
                </div>
              );
            })}
          </div>
        </CM.Trigger>
        {menuNode && <NodeMenu row={menuNode} selected={selected} rows={rows} onRefresh={() => refreshNode(menuNode)} />}
      </CM.Root>
    </div>
  );
}

function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<span className="rounded-sm bg-[#e6b450]/40">{text.slice(i, i + q.length)}</span>{text.slice(i + q.length)}</>;
}

/** Object name for DDL keywords; PG routines carry their signature in the object name. */
function dropStatement(d: DataSource, n: TreeNode): { sql: string; confirmName?: string } {
  const e = d.engine;
  if (n.kind === "database" || n.kind === "schema" || n.kind === "redisdb") {
    if (e === "mongodb") return { sql: `use ${n.name}\ndb.dropDatabase()`, confirmName: n.name };
    if (e === "redis") return { sql: `SELECT ${n.ns[0]}\nFLUSHDB`, confirmName: n.ns[0] };
    if (e === "oracle") return { sql: `DROP USER ${quoteIdent(e, n.name)} CASCADE;`, confirmName: n.name };
    if (n.kind === "schema") return { sql: `DROP SCHEMA ${quoteIdent(e, n.name)}${e === "sqlserver" ? "" : " CASCADE"};`, confirmName: n.name };
    return { sql: `DROP DATABASE ${quoteIdent(e, n.name)};`, confirmName: n.name };
  }
  if (e === "mongodb") return n.kind === "index" ? { sql: `db.getCollection(${JSON.stringify(n.object)}).dropIndex(${JSON.stringify(n.name)})` } : { sql: `db.getCollection(${JSON.stringify(n.object)}).drop()` };
  if (e === "redis") return { sql: `DEL ${n.object}` };
  if (n.kind === "routine" && e === "postgres") {
    const [name, args] = [n.object!.slice(0, n.object!.indexOf("(")), n.object!.slice(n.object!.indexOf("("))];
    return { sql: `DROP ${n.detail === "procedure" ? "PROCEDURE" : n.detail === "aggregate" ? "AGGREGATE" : "FUNCTION"} ${qualified(e, n.ns, name)}${args};` };
  }
  if (n.kind === "routine") return { sql: `DROP ${n.detail === "function" ? "FUNCTION" : n.detail === "package" ? "PACKAGE" : "PROCEDURE"} ${qualified(e, n.ns, n.object!)};` };
  if (n.kind === "trigger" && e === "postgres") return { sql: `-- PostgreSQL triggers belong to a table:\nDROP TRIGGER ${quoteIdent(e, n.name)} ON ${qualified(e, n.ns, n.detail || "table_name")};` };
  if (n.kind === "index") return { sql: e === "mysql" || e === "sqlserver" ? `DROP INDEX ${quoteIdent(e, n.name)} ON ${qualified(e, n.ns, n.object!)};` : `DROP INDEX ${qualified(e, n.ns, n.name)};` };
  const word = { table: "TABLE", view: "VIEW", matview: "MATERIALIZED VIEW", trigger: "TRIGGER", event: "EVENT", sequence: "SEQUENCE", type: "TYPE" }[n.kind as string] ?? "TABLE";
  return { sql: `DROP ${word} ${qualified(e, n.ns, n.object!)};` };
}

async function sqlScript(d: DataSource, n: TreeNode, kind: "select" | "insert" | "ddl" | "drop"): Promise<string> {
  const e = d.engine;
  const q = qualified(e, n.ns, n.object!);
  if (kind === "drop") return dropStatement(d, n).sql;
  if (kind === "ddl") return (await api<{ ddl: string }>("meta/ddl", { ds: d.id, ns: n.ns, kind: n.kind, object: n.object })).ddl;
  const info = await api<TableInfo>("meta/table", { ds: d.id, ns: n.ns, object: n.object });
  const cols = info.columns.map((c) => quoteIdent(e, c.name));
  if (kind === "select") return `SELECT ${cols.join(", ")}\nFROM ${q};\n`;
  const ins = info.columns.filter((c) => !c.generated && c.identity !== "a");
  // $vN$ are Live Template fields, filled one by one with Tab in the console; the raw
  // SQL executor has no parameter binding, so a driver-style ? would never be runnable.
  return `INSERT INTO ${q} (${ins.map((c) => quoteIdent(e, c.name)).join(", ")})\nVALUES (${ins.map((_, i) => `$v${i + 1}$`).join(", ")});\n`;
}

function NodeMenu({ row, selected, rows, onRefresh }: { row: Row; selected: string[]; rows: Row[]; onRefresh: () => void }) {
  const { n, d } = row;
  const e = d.engine;
  if (e === "kafka") return <KafkaMenu n={n} d={d} onRefresh={onRefresh} />;
  const ro = readOnly(e);
  const sql = isSql(e);
  const multi = rows.filter((r) => selected.includes(r.id) && r.d.id === d.id && r.n.ns.join("/") === n.ns.join("/") && ["table", "collection", "prefix", "rediskey"].includes(r.n.kind)).map((r) => (r.n.kind === "prefix" ? r.n.object + "*" : r.n.object!));
  const self = n.kind === "prefix" ? n.object + "*" : n.object;
  const objects = multi.length > 1 ? multi : self ? [self] : [];
  const nsLabel = n.ns.join(".");
  const ref = n.kind === "datasource" ? dsLabel(d) : n.kind === "column" ? `${n.object}.${n.name}` : n.object && sql && DATA_KINDS.concat(DDL_KINDS).includes(n.kind) ? qualified(e, n.ns, n.object) : n.object || nsLabel || n.name;
  const items: ReactNode[] = [];
  const add = (node: ReactNode) => items.push(node);
  const stmt = (title: string, s: string, confirmName?: string, note?: string) => openDialog({ kind: "statement", title, ds: d.id, ns: n.ns, sql: s, confirmName, note });
  const isData = DATA_KINDS.includes(n.kind);
  const isContainer = ["database", "schema", "redisdb"].includes(n.kind);
  const run = (p: Promise<void>) => p.catch((err) => setStatus(String((err as Error).message)));

  if (n.kind === "more") return <CM.Content><CM.Item onSelect={() => scanRedis(d.id, n.ns[0])}>Continue Scanning</CM.Item></CM.Content>;
  if (isData) add(<CM.Item key="edit" shortcut="F4" onSelect={() => openTab({ kind: "data", ds: d.id, ns: n.ns, object: n.object!, objectKind: n.kind })}>Edit Data</CM.Item>);
  if (n.kind === "datasource" || isContainer || n.kind === "table" || n.kind === "collection") {
    const canCreate = ((sql && !ro) || e === "mongodb") && (n.kind === "datasource" || isContainer);
    add(
      <CM.Sub key="new" label="New">
        <CM.Item onSelect={() => newConsole(d.id, n.ns.length ? n.ns : undefined)}>Query Console</CM.Item>
        {canCreate && n.kind === "datasource" && e !== "sqlite" && e !== "oracle" && <CM.Item onSelect={() => openDialog({ kind: "database", ds: d.id, ns: [], target: "database" })}>Database</CM.Item>}
        {canCreate && ((dbSchemas(e) && n.kind === "database") || (e === "oracle" && n.kind === "datasource")) && <CM.Item onSelect={() => openDialog({ kind: "database", ds: d.id, ns: n.ns, target: "schema" })}>Schema</CM.Item>}
        {canCreate && n.kind !== "datasource" && !(dbSchemas(e) && n.kind === "database") && (sql
          ? <CM.Item onSelect={() => openDialog({ kind: "modify", ds: d.id, ns: n.ns })}>Table</CM.Item>
          : <CM.Item onSelect={() => openDialog({ kind: "database", ds: d.id, ns: n.ns, target: "collection" })}>Collection</CM.Item>)}
      </CM.Sub>,
    );
  }
  if (DDL_KINDS.includes(n.kind) && sql) add(<CM.Item key="ddl" onSelect={() => openTab({ kind: "ddl", ds: d.id, ns: n.ns, object: n.object!, objectKind: n.kind })}>Go to DDL</CM.Item>);
  if (sql && (n.kind === "datasource" || isContainer || ["table", "view", "matview"].includes(n.kind))) {
    const dns = n.kind === "datasource" ? defaultNS(d) : dbSchemas(e) && n.kind === "database" ? [n.ns[0], defaultNS(d)[1]] : n.ns;
    add(
      <CM.Sub key="diagram" label="Diagrams">
        <CM.Item onSelect={() => openTab({ kind: "diagram", ds: d.id, ns: dns, focus: ["table", "view", "matview"].includes(n.kind) ? n.object : undefined })}>Show Visualization</CM.Item>
      </CM.Sub>,
    );
  }
  if (n.kind === "table" && sql && !ro) add(<CM.Item key="mod" onSelect={() => openDialog({ kind: "modify", ds: d.id, ns: n.ns, table: n.object })}>Modify Table…</CM.Item>);
  if ((n.kind === "database" && (e === "mysql" || dbSchemas(e))) || (n.kind === "schema" && dbSchemas(e))) {
    const target = n.kind === "schema" ? "schema" : "database";
    add(<CM.Item key="modns" onSelect={() => openDialog({ kind: "database", ds: d.id, ns: n.ns, target, name: n.name })}>{target === "schema" ? "Modify Schema…" : "Modify Database…"}</CM.Item>);
  }
  if (n.kind === "matview") add(<CM.Item key="rmv" onSelect={() => stmt("Refresh Materialized View", e === "oracle" ? `BEGIN\n  DBMS_MVIEW.REFRESH(${sqlLiteral(e, `"${n.ns[0]}"."${n.object}"`)});\nEND;\n/` : `REFRESH MATERIALIZED VIEW ${qualified(e, n.ns, n.object!)};`)}>Refresh Materialized View</CM.Item>);
  add(<CM.Item key="ref" onSelect={() => copyText(ref, `reference ${ref}`)}>Copy Reference</CM.Item>);
  if ((n.kind === "table" || n.kind === "view") && sql) {
    const script = (k: "select" | "insert" | "ddl" | "drop", to: "console" | "clip") =>
      run(sqlScript(d, n, k).then((s) => {
        if (to === "clip") return copyText(s, `${k.toUpperCase()} script`);
        // An INSERT template carries $vN$ fields: insert it as a snippet so its values are fillable.
        if (k === "insert") insertTemplate(d.id, s, n.ns);
        else insertIntoConsole(d.id, s, n.ns);
      }));
    add(
      <CM.Sub key="scripts" label="SQL Scripts">
        {(ro ? (["select", "ddl"] as const) : (["select", "insert", "ddl", "drop"] as const)).map((k) => (
          <CM.Sub key={k} label={k === "ddl" ? "DDL" : k.toUpperCase() + " Script"}>
            <CM.Item onSelect={() => script(k, "console")}>To Query Console</CM.Item>
            <CM.Item onSelect={() => script(k, "clip")}>To Clipboard</CM.Item>
          </CM.Sub>
        ))}
      </CM.Sub>,
    );
  }
  add(<CM.Sep key="s1" />);
  if ((n.kind !== "datasource" && isContainer) || ["table", "view", "matview", "collection", "prefix", "rediskey"].includes(n.kind)) {
    add(<CM.Item key="exp" onSelect={() => openDialog({ kind: "export", ds: d.id, ns: n.ns, objects: isContainer ? [] : objects })}>Export Data{objects.length > 1 ? ` (${objects.length} objects)` : ""}…</CM.Item>);
  }
  if ((isContainer || n.kind === "table" || n.kind === "collection") && e !== "redis" && !ro && !(dbSchemas(e) && n.kind === "database")) add(<CM.Item key="imp" onSelect={() => openDialog({ kind: "import", ds: d.id, ns: n.ns, table: n.kind === "table" || n.kind === "collection" ? n.object : undefined })}>Import Data from File…</CM.Item>);
  if (["table", "collection", "prefix", "rediskey"].includes(n.kind) && !ro) add(<CM.Item key="cpy" onSelect={() => openDialog({ kind: "copyTable", ds: d.id, ns: n.ns, objects })}>Copy Table to{objects.length > 1 ? ` (${objects.length} objects)` : ""}…</CM.Item>);
  if (isContainer && ((sql && !ro) || e === "redis") && !(dbSchemas(e) && n.kind === "database")) add(<CM.Item key="run" onSelect={() => openDialog({ kind: "runScript", ds: d.id, ns: n.ns })}>Run Script…</CM.Item>);
  if (n.kind === "redisdb") add(<CM.Item key="scan" onSelect={() => scanRedis(d.id, n.ns[0])}>Continue Scanning</CM.Item>);
  add(<CM.Sep key="s2" />);
  if (["table", "collection", "rediskey"].includes(n.kind) && !ro) {
    const newName = n.object + (e === "redis" ? ":renamed" : "_renamed");
    const renameSql = e === "sqlserver" ? `EXEC sp_rename ${sqlLiteral(e, `${n.ns[1]}.${n.object}`)}, ${sqlLiteral(e, newName)};` : e === "mysql" ? `RENAME TABLE ${qualified(e, n.ns, n.object!)} TO ${qualified(e, n.ns, newName)};` : sql ? `ALTER TABLE ${qualified(e, n.ns, n.object!)} RENAME TO ${quoteIdent(e, newName)};` : e === "mongodb" ? `db.getCollection(${JSON.stringify(n.object)}).renameCollection(${JSON.stringify(newName)})` : `RENAME ${n.object} ${newName}`;
    add(<CM.Item key="ren" onSelect={() => stmt(`Rename ${n.object}`, renameSql, undefined, "Edit the new name in the statement.")}>Rename…</CM.Item>);
  }
  if (n.kind === "table" && sql && !ro) add(<CM.Item key="trunc" onSelect={() => stmt(`Truncate ${n.object}`, e === "sqlite" ? `DELETE FROM ${qualified(e, n.ns, n.object!)};` : `TRUNCATE TABLE ${qualified(e, n.ns, n.object!)};`)}>Truncate</CM.Item>);
  const droppable = isContainer || DDL_KINDS.includes(n.kind) || n.kind === "collection" || n.kind === "rediskey" || n.kind === "index";
  if (droppable && !ro && !(e === "sqlite" && n.kind === "schema") && !(n.kind === "index" && e === "mongodb" && n.name === "_id_")) {
    const dr = dropStatement(d, n);
    add(<CM.Item key="drop" danger onSelect={() => stmt(`${e === "redis" && isContainer ? "Flush" : "Drop"} ${n.name}`, dr.sql, dr.confirmName)}>{e === "redis" && isContainer ? "Flush Database" : e === "redis" ? "Delete Key" : "Drop"}</CM.Item>);
  }
  if (n.kind === "datasource") add(<CM.Item key="props" onSelect={() => openDialog({ kind: "datasources", ds: d.id })}>Properties</CM.Item>);
  add(<CM.Item key="refresh" onSelect={onRefresh}>Refresh</CM.Item>);
  return <CM.Content>{items}</CM.Content>;
}