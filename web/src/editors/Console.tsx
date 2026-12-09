import { acceptCompletion, completionStatus, snippet, snippetCompletion, type Completion } from "@codemirror/autocomplete";
import { sql } from "@codemirror/lang-sql";
import { forEachDiagnostic, forceLinting, lintGutter, linter, type Action, type Diagnostic } from "@codemirror/lint";
import { openSearchPanel, searchKeymap } from "@codemirror/search";
import { EditorSelection, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import CodeMirror from "@uiw/react-codemirror";
import { Braces, Check, ChevronDown, History, Play, Square, Undo2, WandSparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { language, sqlDialect } from "../components/CodeBox";
import { EngineBadge } from "../Explorer";
import type { DataSource, Engine, Result } from "../lib";
import { api, dbSchemas, dsLabel, isObj, isSql, now, readOnly, templatesFor, tintStyle } from "../lib";
import type { ConsoleTab, ResultTab } from "../store";
import { addHistory, confirmAsk, endTask, insertIntoConsole, invalidateTree, log, openDialog, sessionOf, setStatus, startTask, updateTab, useStore } from "../store";
import { DM, IconButton, Select, Sep } from "../components/ui";
import { bottomPanel } from "../Terminal";

// Editor views by tab, for "jump to error line" from Output.
const views = new Map<string, EditorView>();

export function jumpToLine(tabId: string, line: number) {
  const v = views.get(tabId);
  if (!v) return;
  useStore.setState({ activeId: tabId });
  const l = v.state.doc.line(Math.min(Math.max(1, line), v.state.doc.lines));
  v.dispatch({ selection: EditorSelection.cursor(l.from), scrollIntoView: true });
  v.focus();
}

/** Live Template text → CodeMirror snippet: $name$ variables become fields filled one by one with Tab. */
const toSnippet = (text: string) => text.replace(/\$(\w+)\$/g, "${$1}");

/** Inserts a Live Template at the caret of the active console of ds (or opens one in ns). */
export function insertTemplate(ds: string, text: string, ns?: string[]) {
  const s = useStore.getState();
  const active = s.tabs.find((t) => t.id === s.activeId);
  const v = active?.kind === "console" && active.ds === ds ? views.get(active.id) : undefined;
  if (!v) return insertIntoConsole(ds, text, ns);
  const { from, to } = v.state.selection.main;
  snippet(toSnippet(text))(v, null, from, to);
  requestAnimationFrame(() => v.focus());
}

const REDIS_COMMANDS = ["GET", "SET", "DEL", "UNLINK", "EXISTS", "EXPIRE", "PEXPIRE", "PERSIST", "TTL", "PTTL", "TYPE", "RENAME", "HGETALL", "HGET", "HSET", "HDEL", "HSCAN", "LRANGE", "LPUSH", "RPUSH", "LPOP", "RPOP", "LLEN", "SMEMBERS", "SADD", "SREM", "SSCAN", "SCARD", "ZRANGE", "ZADD", "ZREM", "ZSCAN", "ZCARD", "XADD", "XRANGE", "XLEN", "XDEL", "SCAN", "INFO", "PING", "SELECT", "DBSIZE", "CLIENT LIST", "SLOWLOG GET", "MEMORY USAGE", "OBJECT ENCODING", "CONFIG GET", "ACL LIST", "KEYS", "FLUSHDB", "MULTI", "EXEC"];

const REDIS_ARGS = ["MATCH", "COUNT", "TYPE", "EX", "PX", "NX", "XX", "KEEPTTL", "GET", "WITHSCORES", "LIMIT", "BYSCORE", "BYLEX", "REV"];

const MONGO_OPERATORS = ["$match", "$group", "$project", "$sort", "$limit", "$skip", "$lookup", "$unwind", "$count", "$addFields", "$set", "$unset", "$facet", "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$and", "$or", "$not", "$nor", "$exists", "$type", "$regex", "$elemMatch", "$size", "$all", "$inc", "$push", "$pull", "$addToSet", "$sum", "$avg", "$min", "$max", "$first", "$last"];

const MONGO_METHODS = ["find", "findOne", "countDocuments", "estimatedDocumentCount", "distinct", "aggregate", "insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "deleteOne", "deleteMany", "createIndex", "dropIndex", "getIndexes", "drop", "sort", "skip", "limit", "project", "explain", "getCollection", "runCommand", "adminCommand"];

const SQL_EXTRA = ["SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "LIMIT", "INSERT INTO", "UPDATE", "DELETE FROM", "JOIN", "LEFT JOIN"];

/** Table → columns for completion (SQL), or collection names (MongoDB), per data source and namespace. */
function useSchemaNames(d: DataSource, ns: string[]) {
  const [schema, setSchema] = useState<Record<string, string[]>>({});
  const version = useStore((s) => s.metaVersion);
  const key = d.id + "/" + ns.join("/");
  useEffect(() => {
    let live = true;
    if (isSql(d.engine)) api<Record<string, string[]>>("meta/columns", { ds: d.id, ns }).then((s) => live && setSchema(s), () => {});
    else if (d.engine === "mongodb")
      api<{ kind: string; name: string }[]>("meta/children", { ds: d.id, kind: "database", ns }).then((nodes) => live && setSchema(Object.fromEntries(nodes.map((n) => [n.name, []]))), () => {});
    return () => { live = false; };
  }, [key, version]); // eslint-disable-line react-hooks/exhaustive-deps
  return schema;
}

function completions(e: Engine, tables: string[]): Completion[] {
  const custom = useStore.getState().customTemplates;
  const tpl = templatesFor(e, custom).map((t) => snippetCompletion(toSnippet(t.text), { label: t.abbr, detail: t.description, type: "text", boost: 10 }));
  if (e === "redis") return [...tpl, ...REDIS_COMMANDS.map((c) => ({ label: c, type: "keyword" })), ...REDIS_ARGS.map((a) => ({ label: a, type: "keyword", detail: "argument" }))];
  if (e === "mongodb") return [...tpl, ...tables.map((c) => ({ label: c, type: "class", detail: "collection" })), ...MONGO_METHODS.map((m) => ({ label: m, type: "method" })), ...MONGO_OPERATORS.map((o) => ({ label: o, type: "keyword", detail: "operator" }))];
  return [...tpl, ...SQL_EXTRA.map((k) => ({ label: k, type: "keyword" }))];
}

function reformat(e: Engine, text: string) {
  if (!isSql(e)) return text;
  // Literals, quoted identifiers and comments pass through untouched.
  const kept: string[] = [];
  const lit = new RegExp([e === "mysql" ? String.raw`'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"` : `'[^']*'|"[^"]*"`, "`[^`]*`", String.raw`\$(\w*)\$[\s\S]*?\$\1\$`, "--[^\\n]*", String.raw`/\*[\s\S]*?\*/`].join("|"), "g");
  return text.replace(lit, (m) => `\u0000${kept.push(m) - 1}\u0000`)
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim().replace(/[ \t]+/g, " ").replace(/\b(select|from|where|and|or|order by|group by|having|limit|offset|join|left join|right join|inner join|on|values|set|insert into|update|delete from|union all|union)\b/gi, (m) => m.toUpperCase())
      .replace(/\s+(FROM|WHERE|ORDER BY|GROUP BY|HAVING|LIMIT|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|VALUES|SET|UNION ALL|UNION)\s+/g, "\n$1 ").replace(/\s+(AND|OR)\s+/g, "\n  $1 "))
    .filter(Boolean)
    .join(";\n\n").replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]) + ";\n";
}

/** Rough statement text for the confirmation check (the server does the real split). */
function roughStatements(text: string, from: number, to: number, mode: string): string[] {
  if (to > from) return text.slice(from, to).split(/;\s*\n|\n(?=\s*db\.)|\n/).filter((s) => s.trim());
  if (mode === "all") return text.split(/;\s*\n|\n/).filter((s) => s.trim());
  const start = Math.max(text.lastIndexOf(";", from - 1), text.lastIndexOf("\n\n", from - 1)) + 1;
  const ends = [text.indexOf(";", from), text.indexOf("\n\n", from)].filter((i) => i >= 0);
  return [text.slice(start, ends.length ? Math.min(...ends) : text.length)];
}

type Risk = "where" | "keys" | "danger";

/** Static checks shared by the editor diagnostics and the pre-execute confirmation. */
function riskyStatement(e: Engine, s: string): Risk | null {
  const low = s.toLowerCase().replace(/--.*$/gm, "").trim();
  if (isSql(e)) {
    if (/^(update|delete)\b/.test(low) && !/\bwhere\b/.test(low)) return "where";
    if (/^(drop|truncate)\b/.test(low)) return "danger";
    return null;
  }
  if (e === "redis") {
    if (/^keys\b/.test(low)) return "keys";
    if (/^(flushdb|flushall)\b/.test(low)) return "danger";
    return null;
  }
  if (/\.(deletemany|updatemany)\(\s*\{\s*\}/.test(low) || /\.drop(database)?\(\)/.test(low)) return "danger";
  return null;
}

function isDangerous(e: Engine, s: string, policy: string) {
  if (policy === "never") return false;
  const low = s.toLowerCase().replace(/--.*$/gm, "").trim();
  if (policy === "always" && /^(insert|update|delete|drop|truncate|alter|create|replace|del|unlink|flush|set\s)|\.(insert|update|delete|replace|drop)/.test(low)) return true;
  const risk = riskyStatement(e, s);
  return risk !== null && risk !== "keys";
}

/** Statement ranges for editor checks; the server does the real split on execution. */
function statementRanges(text: string, e: Engine): { from: number; to: number; text: string }[] {
  const out: { from: number; to: number; text: string }[] = [];
  const add = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const lead = raw.search(/\S/);
    if (lead < 0) return;
    const body = raw.slice(lead);
    out.push({ from: start + lead, to: start + lead + body.trimEnd().length, text: body.trim() });
  };
  let start = 0;
  for (const m of text.matchAll(isSql(e) ? /;|\n\s*\n/g : /\n/g)) {
    add(start, m.index!);
    start = m.index! + m[0].length;
  }
  add(start, text.length);
  return out;
}

const RISK_MESSAGE: Record<Risk, string> = {
  where: "UPDATE / DELETE without WHERE affects every row",
  keys: "KEYS walks the whole keyspace and blocks Redis; use SCAN",
  danger: "This statement removes an object or many rows",
};

function quickActions(kind: Risk, e: Engine): Action[] {
  if (kind === "where") return [{ name: "Add WHERE 1 = 0", apply: (view, _from, to) => view.dispatch({ changes: { from: to, insert: " WHERE 1 = 0" } }) }];
  if (kind === "keys") return [{
    name: "Replace with SCAN",
    apply: (view, from, to) => {
      const m = /^keys\s+(\S+)/i.exec(view.state.doc.sliceString(from, to));
      view.dispatch({ changes: { from, to, insert: `SCAN 0 MATCH ${m?.[1] ?? "*"} COUNT 1000` } });
    },
  }];
  const prefix = e === "redis" ? "# " : e === "mongodb" ? "// " : "-- ";
  return [{
    name: "Comment out",
    apply: (view, from, to) => {
      const changes: { from: number; insert: string }[] = [];
      let p = from;
      for (const line of view.state.doc.sliceString(from, to).split("\n")) {
        if (line.trim()) changes.push({ from: p, insert: prefix });
        p += line.length + 1;
      }
      view.dispatch({ changes });
    },
  }];
}

/** Live diagnostics, with quick fixes on hover, in the lint panel, and on Alt-Enter. */
function consoleChecks(e: Engine) {
  return [lintGutter(), linter((view) => {
    const out: Diagnostic[] = [];
    for (const s of statementRanges(view.state.doc.toString(), e)) {
      const kind = riskyStatement(e, s.text);
      if (kind) out.push({ from: s.from, to: s.to, severity: kind === "keys" ? "info" : "warning", message: RISK_MESSAGE[kind], actions: quickActions(kind, e), source: "dbjack" });
    }
    return out;
  }, { delay: 300 })];
}

/** Applies the first quick fix on the diagnostic under the caret. */
const quickFix: Command = (view) => {
  const pos = view.state.selection.main.head;
  let applied = false;
  forEachDiagnostic(view.state, (d, from, to) => {
    if (applied || pos < from || pos > to || !d.actions?.length) return;
    d.actions[0].apply(view, from, to);
    applied = true;
  });
  if (applied) forceLinting(view);
  return applied;
};

export function defaultView(r: Result): ResultTab["view"] {
  if (r.columns?.length) {
    if (r.explain && r.columns.length === 1 && r.rows?.length === 1) return "text";
    return "table";
  }
  if (r.docs) return "tree";
  const v = r.reply;
  if (Array.isArray(v) && v.length && v.every((x) => x === null || typeof x !== "object")) return "table";
  if (isObj(v) && "$map" in v) return "table";
  if (Array.isArray(v) && v.length) return "tree";
  return "text";
}

let resultSeq = 0;

export function ConsoleEditor({ tab, d }: { tab: ConsoleTab; d: DataSource }) {
  const theme = useStore((s) => s.settings.theme);
  const settings = useStore((s) => s.settings);
  const customTemplates = useStore((s) => s.customTemplates);
  const txOpen = useStore((s) => s.txOpen[tab.id]);
  const view = useRef<EditorView | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [nsOptions, setNsOptions] = useState<string[][]>([tab.ns]);
  const e = d.engine;
  const sqlish = isSql(e);
  const session = sessionOf(tab.id);
  const schema = useSchemaNames(d, tab.ns);

  useEffect(() => {
    // Namespace choices: databases (and schemas) of the data source.
    let live = true;
    (async () => {
      try {
        const top = await api<{ name: string; ns: string[] }[]>("meta/children", { ds: d.id, kind: "datasource", ns: [] });
        let opts = top.map((n) => n.ns);
        if (dbSchemas(e)) {
          const schemas = await api<{ ns: string[] }[]>("meta/children", { ds: d.id, kind: "database", ns: [tab.ns[0]] });
          opts = [...schemas.map((s) => s.ns), ...top.filter((t) => t.ns[0] !== tab.ns[0]).map((t) => [t.ns[0], e === "postgres" ? "public" : "dbo"])];
        }
        if (live) setNsOptions(opts.some((o) => o.join("/") === tab.ns.join("/")) ? opts : [tab.ns, ...opts]);
      } catch {
        /* keep current */
      }
    })();
    return () => { live = false; };
  }, [d.id, tab.ns[0]]); // eslint-disable-line react-hooks/exhaustive-deps

  const stop = async () => {
    try {
      const r = await api<{ message: string }>("cancel", { session });
      log([{ kind: "warn", text: `Cancel requested: ${r.message}` }]);
    } catch (err) {
      log([{ kind: "error", text: `Cancel failed: ${(err as Error).message}` }]);
    }
  };

  const run = async (mode: "current" | "all" | "plan" | "analyse") => {
    const v = view.current;
    if (!v || running) return;
    const text = v.state.doc.toString();
    const sel = v.state.selection.main;
    if (!text.trim()) return;
    if (mode === "analyse" && !(await confirmAsk("Explain Analyse actually executes the statement, including writes. Continue?", "Execute"))) return;
    const rough = roughStatements(text, sel.from, sel.to, mode);
    const danger = rough.find((s) => isDangerous(e, s, settings.confirm));
    if (danger && !(await confirmAsk(`This statement may modify or remove a lot of data:\n\n${danger.trim().slice(0, 300)}\n\nExecute it anyway?`, "Execute"))) return;
    if (e === "redis" && rough.some((s) => /^\s*keys\b/i.test(s))) log([{ kind: "warn", text: "Hint: KEYS walks the whole keyspace and blocks Redis; prefer SCAN 0 MATCH <pattern> COUNT 1000" }]);
    if (e === "redis" && rough.some((s) => /^\s*(subscribe|psubscribe|ssubscribe|monitor|sync|psync)\b/i.test(s))) log([{ kind: "warn", text: "Hint: SUBSCRIBE / MONITOR / SYNC return only their first reply; live messages are not shown. Run one on its own line, and the session connection resets afterwards" }]);
    const ac = new AbortController();
    abort.current = ac;
    setRunning(true);
    useStore.setState((s) => ({ running: { ...s.running, [tab.id]: true } }));
    const task = startTask(`Executing · ${tab.title}`, () => stop());
    setStatus(`Executing in ${dsLabel(d)}…`);
    try {
      const resp = await api<{ results: Result[]; ns: string[]; txOpen: boolean }>("exec", {
        session, ds: d.id, ns: tab.ns, tx: tab.tx, text, cursor: sel.head, selFrom: sel.from, selTo: sel.to, mode, pageSize: settings.pageSize, onError: tab.onError ?? "stop",
      }, ac.signal);
      const prompt = (tab.ns.filter(Boolean).join(".") || dsLabel(d)) + ">";
      const lines: Parameters<typeof log>[0] = [];
      const tabs: ResultTab[] = [];
      for (const r of resp.results) {
        lines.push({ kind: "stmt", text: `${prompt} ${r.statement.length > 600 ? r.statement.slice(0, 600) + "…" : r.statement}`, tab: tab.id, line: r.line });
        for (const m of r.messages ?? []) lines.push({ kind: "warn", text: `[${m.level}] ${m.text}` });
        if (r.error) {
          lines.push({ kind: "error", text: r.error + (r.errorLine ? ` (line ${r.errorLine})` : ""), tab: tab.id, line: r.errorLine ?? r.line });
          continue;
        }
        if (r.columns?.length) lines.push({ kind: "info", text: `${r.rows?.length ?? 0}${r.hasMore ? "+" : ""} row${r.rows?.length === 1 ? "" : "s"} retrieved in ${r.ms} ms` });
        else if (r.docs) lines.push({ kind: "info", text: `${r.docs.length}${r.hasMore ? "+" : ""} document${r.docs.length === 1 ? "" : "s"} in ${r.ms} ms` });
        else if (r.affected !== undefined && r.affected !== null) lines.push({ kind: "info", text: `${r.affected} row${r.affected === 1 ? "" : "s"} affected in ${r.ms} ms` });
        else lines.push({ kind: "info", text: `${r.tag ? r.tag + " " : ""}completed in ${r.ms} ms` });
        if (r.columns?.length || r.docs || r.hasReply) {
          const title = r.statement.replace(/\s+/g, " ").slice(0, 28);
          tabs.push({ ...r, id: `r${++resultSeq}`, title: tabs.length || resp.results.length > 1 ? title : title, view: defaultView(r), ns: r.ns ?? resp.ns ?? tab.ns });
        }
      }
      log(lines);
      if (resp.results.some((r) => r.ddl && !r.error)) {
        invalidateTree(d.id);
        log([{ kind: "info", text: "Database Explorer synchronized" }]);
      }
      if (resp.ns && resp.ns.join("/") !== tab.ns.join("/") && resp.ns.every((x) => x !== undefined)) updateTab(tab.id, { ns: resp.ns });
      addHistory(d.id, resp.results.map((r) => r.statement).join(sqlish ? ";\n" : "\n"), resp.ns ?? tab.ns);
      const failed = resp.results.some((r) => r.error);
      useStore.setState((s) => {
        const pinned = (s.results[tab.id] ?? []).filter((r) => r.pinned);
        return {
          txOpen: { ...s.txOpen, [tab.id]: resp.txOpen },
          results: { ...s.results, [tab.id]: [...pinned, ...tabs] },
          servicesTab: { ...s.servicesTab, [tab.id]: failed || !tabs.length ? "output" : tabs[0].id },
        };
      });
      setStatus(failed ? "Execution failed — see Output" : `Executed ${resp.results.length} statement${resp.results.length === 1 ? "" : "s"} · ${now()}`);
    } catch (err) {
      if ((err as Error).name === "AbortError") log([{ kind: "warn", text: "Request aborted" }]);
      else log([{ kind: "error", text: (err as Error).message }]);
      setStatus("Execution failed — see Output");
      useStore.setState((s) => ({ servicesTab: { ...s.servicesTab, [tab.id]: "output" } }));
    } finally {
      endTask(task);
      // Query results live in the Services tool window: bring it forward even when Terminal was shown.
      useStore.setState({ bottom: "services" });
      if (bottomPanel.current?.isCollapsed()) bottomPanel.current.expand();
      setRunning(false);
      useStore.setState((s) => ({ running: { ...s.running, [tab.id]: false } }));
      abort.current = null;
    }
  };

  const tx = async (action: "commit" | "rollback") => {
    try {
      const r = await api<{ txOpen: boolean }>("tx", { session, ds: d.id, ns: tab.ns, action });
      useStore.setState((s) => ({ txOpen: { ...s.txOpen, [tab.id]: r.txOpen } }));
      log([{ kind: "info", text: `${action.toUpperCase()} completed` }]);
    } catch (err) {
      log([{ kind: "error", text: (err as Error).message }]);
    }
  };

  const runRef = useRef(run);
  runRef.current = run;
  /** Tab: accept the completion, or expand the Live Template abbreviation before the caret. */
  const expandTemplate = (v: EditorView) => {
    if (completionStatus(v.state) === "active") return acceptCompletion(v);
    const pos = v.state.selection.main.head;
    const line = v.state.doc.lineAt(pos);
    const word = /\w+$/.exec(line.text.slice(0, pos - line.from))?.[0];
    const t = word && templatesFor(e, useStore.getState().customTemplates).find((x) => x.abbr === word);
    if (!t) return false;
    snippet(toSnippet(t.text))(v, null, pos - word.length, pos);
    return true;
  };
  const tables = Object.keys(schema);
  const extensions = useMemo(
    () => [
      ...(isSql(e) ? [sql({ dialect: sqlDialect(e), schema, upperCaseKeywords: true })] : language(e)),
      EditorState.languageData.of(() => [{ autocomplete: completions(e, tables) }]),
      ...(e === "redis" ? [EditorState.languageData.of(() => [{ commentTokens: { line: "#" } }])] : []),
      ...consoleChecks(e),
      Prec.highest(keymap.of([
        { key: "Mod-Enter", run: () => { runRef.current("current"); return true; } },
        { key: "Mod-Shift-Enter", run: () => { runRef.current("all"); return true; } },
        { key: "Tab", run: expandTemplate },
        { key: "Alt-Enter", run: quickFix },
      ])),
      // Keep the search bindings that leave the browser's own shortcuts alone.
      keymap.of([
        ...searchKeymap.filter((b) => !b.key || !["Mod-f", "F3", "Mod-g", "Mod-d"].includes(b.key)),
        { key: "Mod-Alt-f", run: openSearchPanel, scope: "editor search-panel" },
      ]),
      EditorView.lineWrapping,
    ],
    [e, customTemplates, schema], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const executeToFile = () => {
    const v = view.current;
    if (!v) return;
    const sel = v.state.selection.main;
    openDialog({ kind: "export", ds: d.id, ns: tab.ns, objects: [], query: v.state.doc.toString(), session, cursor: sel.head, selFrom: sel.from, selTo: sel.to, mode: "current", title: "Execute to File" });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-panel px-2">
        <IconButton title="Execute (⌘⏎)" onClick={() => run("current")} disabled={running}><Play className="text-ok" /></IconButton>
        <DM.Root>
          <DM.Trigger asChild><IconButton className="w-4" disabled={running}><ChevronDown className="size-3!" /></IconButton></DM.Trigger>
          <DM.Content>
            <DM.Item onSelect={() => run("current")}>Execute Statement / Selection<span className="ml-auto pl-4 text-[11px] opacity-60">⌘⏎</span></DM.Item>
            <DM.Item onSelect={() => run("all")}>Execute All<span className="ml-auto pl-4 text-[11px] opacity-60">⇧⌘⏎</span></DM.Item>
            <DM.Item checked={tab.onError === "skip"} onSelect={() => updateTab(tab.id, { onError: tab.onError === "skip" ? "stop" : "skip" })}>Continue on Error</DM.Item>
            {e === "redis" && <DM.Label>Redis: one pipeline batch — errors never stop later commands in it</DM.Label>}
            {e !== "redis" && <DM.Item onSelect={executeToFile}>Execute to File…</DM.Item>}
            {e !== "redis" && (
              <>
                <DM.Sep />
                <DM.Item onSelect={() => run("plan")}>Explain Plan</DM.Item>
                <DM.Item onSelect={() => run("analyse")} disabled={e === "sqlite" || e === "oracle" || e === "elasticsearch"}>Explain Analyse</DM.Item>
              </>
            )}
          </DM.Content>
        </DM.Root>
        <IconButton title="Stop" disabled={!running} onClick={stop}><Square className={running ? "fill-danger text-danger" : ""} /></IconButton>
        {sqlish && !readOnly(e) && (
          <>
            <Sep />
            <span className="text-muted">Tx:</span>
            <Select value={tab.tx} onChange={(ev) => txOpen ? setStatus("Commit or Rollback before changing Tx mode") : updateTab(tab.id, { tx: ev.target.value as "auto" | "manual" })} disabled={running}>
              <option value="auto">Auto</option>
              <option value="manual">Manual</option>
            </Select>
            <IconButton title="Commit" disabled={tab.tx === "auto" || running} onClick={() => tx("commit")}><Check className="text-ok" /></IconButton>
            <IconButton title="Rollback" disabled={tab.tx === "auto" || running} onClick={() => tx("rollback")}><Undo2 className="text-danger" /></IconButton>
            {txOpen && <span className="rounded bg-[#e6b450]/25 px-1.5 text-[11px]">transaction open</span>}
          </>
        )}
        <Sep />
        <IconButton title="Reformat Code" onClick={() => updateTab(tab.id, { text: reformat(e, view.current?.state.doc.toString() ?? tab.text) })} disabled={!sqlish}><WandSparkles /></IconButton>
        <IconButton title="Query History" onClick={() => openDialog({ kind: "history" })}><History /></IconButton>
        <DM.Root>
          <DM.Trigger asChild><IconButton title="Insert Live Template"><Braces /></IconButton></DM.Trigger>
          <DM.Content>
            {templatesFor(e, customTemplates).map((t) => <DM.Item key={t.engine + t.abbr} onSelect={() => insertTemplate(d.id, t.text)}><span className="w-16 font-mono">{t.abbr}</span><span className="text-muted">{t.description}</span></DM.Item>)}
          </DM.Content>
        </DM.Root>
        <div className="flex-1" />
        <EngineBadge engine={e} />
        <span className="max-w-40 truncate">{dsLabel(d)}</span>
        {e !== "sqlite" && e !== "elasticsearch" && (
          <Select
            title={e === "postgres" ? "Database / schema (another database uses its own connection)" : "Namespace"}
            value={tab.ns.join("/")}
            onChange={(ev) => updateTab(tab.id, { ns: ev.target.value.split("/") })}
            className="max-w-48"
            disabled={running}
          >
            {nsOptions.map((ns) => <option key={ns.join("/")} value={ns.join("/")}>{e === "redis" ? `db${ns[0]}` : ns.join(".") || "(none)"}</option>)}
          </Select>
        )}
      </div>
      <div className="relative min-h-0 flex-1 bg-editor" style={tintStyle(d)}>
        <CodeMirror
          value={tab.text}
          height="100%"
          className="absolute inset-0"
          theme={theme === "darcula" ? "dark" : "light"}
          extensions={extensions}
          onChange={(text) => updateTab(tab.id, { text })}
          onCreateEditor={(v) => { view.current = v; views.set(tab.id, v); }}
          basicSetup={{ highlightActiveLine: true, foldGutter: false, searchKeymap: false }}
        />
        {running && <div className="absolute inset-x-0 top-0 h-0.5 animate-pulse bg-accent" />}
      </div>
    </div>
  );
}