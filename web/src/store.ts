import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { DataSource, LiveTemplate, NodeKind, Result, TreeNode } from "./lib";
import { api, defaultConsoleText, dsLabel, nsDepth, now } from "./lib";

interface TabBase {
  id: string;
  ds: string;
  ns: string[];
}
export interface ConsoleTab extends TabBase {
  kind: "console";
  title: string;
  text: string;
  tx: "auto" | "manual";
  onError?: "stop" | "skip";
}
export interface DataTab extends TabBase {
  kind: "data";
  object: string;
  objectKind: NodeKind;
  filter: string;
  order: string;
  projection?: string;
  page: number;
  size?: number;
  tx?: "auto" | "manual";
}
export interface DdlTab extends TabBase {
  kind: "ddl";
  object: string;
  objectKind: NodeKind;
}
export interface DiagramTab extends TabBase {
  kind: "diagram";
  focus?: string;
}
/** Kafka Producer; object is the topic. */
export interface ProducerTab extends TabBase {
  kind: "producer";
  object: string;
}
export type Tab = ConsoleTab | DataTab | DdlTab | DiagramTab | ProducerTab;
type NewTab = (Omit<ConsoleTab, "id" | "title" | "text" | "tx"> & Partial<ConsoleTab>) | (Omit<DataTab, "id" | "filter" | "order" | "page"> & Partial<DataTab>) | Omit<DdlTab, "id"> | Omit<DiagramTab, "id"> | Omit<ProducerTab, "id">;

export interface Settings {
  pageSize: number;
  theme: "light" | "darcula";
  confirm: "always" | "dangerous" | "never";
  /** Terminal shell path; empty = the server's default. */
  shell?: string;
}

export interface Shell {
  name: string;
  path: string;
}

export interface TerminalTab {
  id: string;
  title: string;
  shell: string;
}

export interface ExportDialog {
  kind: "export";
  ds: string;
  ns: string[];
  objects: string[];
  filter?: string;
  order?: string;
  query?: string;
  session?: string;
  cursor?: number;
  selFrom?: number;
  selTo?: number;
  mode?: string;
  table?: string;
  title?: string;
}

export type Dialog =
  | { kind: "datasources"; ds?: string }
  | { kind: "settings" }
  | { kind: "history" }
  | { kind: "statement"; title: string; ds: string; ns: string[]; sql: string; confirmName?: string; note?: string; readOnly?: boolean }
  | { kind: "modify"; ds: string; ns: string[]; table?: string }
  | { kind: "database"; ds: string; ns: string[]; target: "database" | "schema" | "collection"; name?: string }
  | ExportDialog
  | { kind: "import"; ds: string; ns: string[]; table?: string }
  | { kind: "copyTable"; ds: string; ns: string[]; objects: string[] }
  | { kind: "runScript"; ds: string; ns: string[] }
  | { kind: "kafkaTopic"; ds: string };

export interface HistoryItem {
  ds: string;
  ns?: string[];
  text: string;
  time: number;
}

export interface OutputLine {
  time: string;
  kind: "stmt" | "info" | "warn" | "error";
  text: string;
  tab?: string;
  line?: number;
}

export interface ResultTab extends Result {
  id: string;
  title: string;
  view: "table" | "tree" | "text";
  pinned?: boolean;
  ns: string[];
}

export interface RedisScan {
  keys: { key: string; type: string; ttl: number }[];
  cursor: string;
  loading?: boolean;
  error?: string;
}

export interface ObjName {
  kind: string;
  ns: string[];
  name: string;
}

interface State {
  datasources: DataSource[];
  dsError?: string;
  tabs: Tab[];
  activeId?: string;
  settings: Settings;
  history: HistoryItem[];
  customTemplates: LiveTemplate[];
  separator: string;
  expanded: Record<string, boolean>;
  tree: Record<string, TreeNode[] | "loading" | { error: string }>;
  redisScan: Record<string, RedisScan>;
  names: Record<string, ObjName[] | "loading">;
  /** Bumped whenever metadata is invalidated, so open editors reload their cached schema. */
  metaVersion: number;
  selected: string[];
  output: OutputLine[];
  results: Record<string, ResultTab[]>;
  servicesTab: Record<string, string>;
  txOpen: Record<string, boolean>;
  running: Record<string, boolean>;
  status: { text: string; progress?: number };
  /** Cancelable tasks keyed by id; each owns its cancel button until it ends. */
  tasks: Record<string, { label: string; onCancel: () => void }>;
  dialog: Dialog | null;
  searchOpen: boolean;
  ask: { message: string; ok: string; resolve: (v: boolean) => void } | null;
  shells: Shell[];
  defaultShell: string;
  bottom: "services" | "terminal";
  terminals: TerminalTab[];
  activeTerminal?: string;
}

let seq = 0;
const uid = () => `t${Date.now().toString(36)}${(seq++).toString(36)}`;

// Sessions are per tab and per page load: they are never restored after a reload.
const pageNonce = Math.random().toString(36).slice(2, 8);
export const sessionOf = (tabId: string) => `${tabId}.${pageNonce}`;

export const useStore = create<State>()(
  persist(
    (): State => ({
      datasources: [],
      tabs: [],
      settings: { pageSize: 500, theme: "darcula", confirm: "dangerous" },
      history: [],
      customTemplates: [],
      separator: ":",
      expanded: {},
      tree: {},
      redisScan: {},
      names: {},
      metaVersion: 0,
      selected: [],
      output: [],
      results: {},
      servicesTab: {},
      txOpen: {},
      running: {},
      status: { text: "Ready" },
      tasks: {},
      dialog: null,
      searchOpen: false,
      ask: null,
      shells: [],
      defaultShell: "",
      bottom: "services",
      terminals: [],
    }),
    {
      name: "dbjack",
      partialize: (s) => ({ tabs: s.tabs, activeId: s.activeId, settings: s.settings, history: s.history, customTemplates: s.customTemplates, separator: s.separator, terminals: s.terminals, activeTerminal: s.activeTerminal }),
    },
  ),
);

const set = useStore.setState;
const get = useStore.getState;

export const dsById = (id: string) => get().datasources.find((d) => d.id === id);
export const setStatus = (text: string, extra: Partial<State["status"]> = {}) => set({ status: { text, ...extra } });

let taskSeq = 0;
/** Registers a cancelable task and returns its id; callers must call endTask on every terminal path. */
export const startTask = (label: string, onCancel: () => void) => {
  const id = `task${++taskSeq}`;
  set((s) => ({ tasks: { ...s.tasks, [id]: { label, onCancel } } }));
  return id;
};
export const endTask = (id: string) => set((s) => {
  const tasks = { ...s.tasks };
  delete tasks[id];
  return { tasks };
});
export const openDialog = (dialog: Dialog) => set({ dialog });
export const closeDialog = () => set({ dialog: null });
export const log = (lines: Omit<OutputLine, "time">[]) => set((s) => ({ output: [...s.output, ...lines.map((l) => ({ time: now(), ...l }))].slice(-3000) }));

export function confirmAsk(message: string, ok = "OK"): Promise<boolean> {
  return new Promise((resolve) => set({ ask: { message, ok, resolve } }));
}

export function tabTitle(t: Tab): string {
  if (t.kind === "console") return t.title;
  if (t.kind === "diagram") return `Diagram · ${t.ns.join(".")}`;
  if (t.kind === "producer") return `${t.object} Producer`.trim();
  if (t.kind === "data" && t.objectKind === "topic") return `${t.object} Consumer`;
  return t.object;
}

// ---------- Explorer cache ----------

export const nodeKey = (ds: string, n: { kind: string; ns: string[]; object?: string; name?: string }) => [ds, n.kind, ...n.ns, n.object ?? n.name ?? ""].join("\u0001");

export async function loadChildren(ds: string, n: TreeNode, force = false) {
  const key = nodeKey(ds, n);
  const cur = get().tree[key];
  if (!force && cur && (cur === "loading" || Array.isArray(cur))) return;
  set((s) => ({ tree: { ...s.tree, [key]: "loading" } }));
  try {
    const nodes = await api<TreeNode[]>("meta/children", { ds, kind: n.kind, ns: n.ns, object: n.object ?? "" });
    set((s) => ({ tree: { ...s.tree, [key]: nodes } }));
  } catch (e) {
    set((s) => ({ tree: { ...s.tree, [key]: { error: String((e as Error).message) } } }));
  }
}

/** Drops cached metadata of a data source and reloads expanded nodes (auto-sync after DDL). */
export function invalidateTree(ds: string) {
  const prefix = ds + "\u0001";
  set((s) => ({
    metaVersion: s.metaVersion + 1,
    tree: Object.fromEntries(Object.entries(s.tree).filter(([k]) => !k.startsWith(prefix))),
    names: Object.fromEntries(Object.entries(s.names).filter(([k]) => k !== ds)),
  }));
}

export async function scanRedis(ds: string, db: string, reset = false) {
  const key = `${ds}/${db}`;
  const cur = get().redisScan[key];
  if (cur?.loading) return;
  if (!reset && cur && cur.cursor === "0") return;
  const cursor = reset || !cur ? "0" : cur.cursor;
  const keys = reset || !cur ? [] : cur.keys;
  set((s) => ({ redisScan: { ...s.redisScan, [key]: { keys, cursor, loading: true } } }));
  try {
    const r = await api<{ cursor: string; keys: RedisScan["keys"] }>("redis/scan", { ds, db: Number(db), cursor, count: 1000 });
    set((s) => ({ redisScan: { ...s.redisScan, [key]: { keys: [...keys, ...r.keys], cursor: r.cursor } } }));
  } catch (e) {
    set((s) => ({ redisScan: { ...s.redisScan, [key]: { keys, cursor, error: String((e as Error).message) } } }));
  }
}

// ---------- tabs ----------

export function openTab(t: NewTab) {
  const s = get();
  if (t.kind === "diagram") {
    const hit = s.tabs.find((x) => x.kind === "diagram" && x.ds === t.ds && x.ns.join("/") === t.ns.join("/"));
    if (hit) {
      if (t.focus) updateTab(hit.id, { focus: t.focus });
      set({ activeId: hit.id });
      return hit.id;
    }
  }
  if (t.kind === "data" || t.kind === "ddl") {
    const hit = s.tabs.find((x) => x.kind === t.kind && x.ds === t.ds && x.ns.join("/") === t.ns.join("/") && "object" in x && x.object === t.object);
    if (hit) {
      if (t.kind === "data") {
        updateTab(hit.id, {
          filter: t.filter ?? (hit as DataTab).filter,
          order: t.order ?? (hit as DataTab).order,
          page: t.page ?? (hit as DataTab).page,
          objectKind: t.objectKind,
          ...(t.size !== undefined ? { size: t.size } : {}),
          ...(t.projection !== undefined ? { projection: t.projection } : {}),
        });
      } else if (t.kind === "ddl") {
        updateTab(hit.id, { objectKind: t.objectKind });
      }
      set({ activeId: hit.id });
      return hit.id;
    }
  }
  const id = uid();
  let tab: Tab;
  if (t.kind === "console") {
    const d = dsById(t.ds);
    const n = s.tabs.filter((x) => x.kind === "console" && x.ds === t.ds).length;
    tab = { tx: "auto", text: d ? defaultConsoleText(d.engine) : "", ...t, id, title: t.title ?? `${d ? dsLabel(d) : "console"}${n ? ` [${n + 1}]` : ""}` } as ConsoleTab;
  } else if (t.kind === "data") {
    tab = { filter: "", order: "", page: 0, ...t, id } as DataTab;
  } else tab = { ...t, id } as Tab;
  set({ tabs: [...s.tabs, tab], activeId: id });
  return id;
}

function endSession(id: string) {
  api("sessions/close", { id: sessionOf(id) }).catch(() => {});
}

export function closeTab(id: string) {
  const s = get();
  const i = s.tabs.findIndex((t) => t.id === id);
  const tabs = s.tabs.filter((t) => t.id !== id);
  const results = { ...s.results };
  delete results[id];
  endSession(id);
  set({ tabs, results, activeId: s.activeId === id ? tabs[Math.min(i, tabs.length - 1)]?.id : s.activeId });
}

export function closeTabs(keep: (t: Tab) => boolean) {
  const s = get();
  s.tabs.filter((t) => !keep(t)).forEach((t) => endSession(t.id));
  const tabs = s.tabs.filter(keep);
  set({ tabs, activeId: tabs.some((t) => t.id === s.activeId) ? s.activeId : tabs[0]?.id });
}

export function updateTab(id: string, patch: Partial<ConsoleTab> | Partial<DataTab> | Partial<DdlTab> | Partial<DiagramTab> | Partial<ProducerTab>) {
  set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? ({ ...t, ...patch } as Tab) : t)) }));
}

export function defaultNS(d: DataSource): string[] {
  const def = d.defaultNamespace ?? "";
  switch (d.engine) {
    case "postgres": return [def || "postgres", "public"];
    case "sqlserver": return [def || "master", "dbo"];
    case "sqlite": return ["main"];
    case "redis": return [def || "0"];
    default: return [def];
  }
}

export function newConsole(ds: string, ns?: string[], text?: string) {
  const d = dsById(ds);
  if (!d || d.engine === "kafka") return;
  return openTab({ kind: "console", ds, ns: ns && ns.length ? ns : defaultNS(d), ...(text !== undefined ? { text } : {}) });
}

export function addHistory(ds: string, text: string, ns?: string[]) {
  set((s) => ({ history: [{ ds, ns, text, time: Date.now() }, ...s.history.filter((h) => !(h.ds === ds && h.text === text))].slice(0, 500) }));
}

/** Inserts text into the active console, or opens a new one. */
export function insertIntoConsole(ds: string | undefined, text: string, ns?: string[]) {
  const s = get();
  const active = s.tabs.find((t) => t.id === s.activeId);
  if (active?.kind === "console" && (!ds || active.ds === ds) && (!ns || active.ns.join("/") === ns.join("/"))) {
    updateTab(active.id, { text: active.text.replace(/\s*$/, "") + (active.text.trim() ? "\n\n" : "") + text });
    return;
  }
  const target = ds ?? active?.ds ?? s.datasources[0]?.id;
  if (target) newConsole(target, ns ?? (active && active.ds === target ? active.ns : undefined), text);
}

// ---------- Deep links: {base}/{tab}/{name@id}/{namespace…}/{object}?{state} ----------

/** Object kinds restorable from a link; anything else falls back to the engine default. */
const OBJECT_KINDS: string[] = ["table", "view", "matview", "routine", "trigger", "event", "sequence", "type", "collection", "rediskey", "topic", "group"];

export const basePath = new URL(document.baseURI).pathname.replace(/\/$/, "");

export function tabUrl(t: Tab): string {
  const d = dsById(t.ds);
  if (!d) return basePath + "/";
  const enc = encodeURIComponent;
  let p = [`${basePath}/${t.kind}/${enc(d.name)}@${d.id}`, ...t.ns.map(enc)].join("/");
  const q = new URLSearchParams();
  if (t.kind === "data" || t.kind === "ddl") {
    p += `/${enc(t.object)}`;
    q.set("okind", t.objectKind);
    if (t.kind === "data") {
      if (t.filter) q.set("filter", t.filter);
      if (t.order) q.set("order", t.order);
      if (t.page) q.set("page", String(t.page + 1));
      if (t.size) q.set("size", String(t.size));
      if (t.projection) q.set("projection", t.projection);
    }
  } else if (t.kind === "diagram" && t.focus) q.set("focus", t.focus);
  const qs = q.toString();
  return p + (qs ? `?${qs}` : "");
}

function openFromUrl() {
  const rest = location.pathname.slice(basePath.length).split("/").filter(Boolean).map(decodeURIComponent);
  const [kind, dsRef, ...tail] = rest;
  if (!kind || !dsRef || !["data", "ddl", "console", "diagram"].includes(kind)) return;
  const id = dsRef.split("@").pop()!;
  const d = dsById(id);
  if (!d) {
    setStatus(`Deep link: data source ${dsRef} not found`);
    return;
  }
  const depth = nsDepth[d.engine];
  const ns = tail.slice(0, depth);
  if (ns.length < depth) return;
  const q = new URLSearchParams(location.search);
  if (kind === "console") {
    const existing = get().tabs.find((t) => t.kind === "console" && t.ds === d.id && t.ns.join("/") === ns.join("/"));
    if (existing && !q.has("q")) set({ activeId: existing.id });
    else newConsole(d.id, ns, q.get("q") ?? undefined);
    return;
  }
  if (kind === "diagram") { openTab({ kind: "diagram", ds: d.id, ns, focus: q.get("focus") ?? undefined }); return; }
  const object = tail.slice(depth).join("/");
  if (!object) return;
  const okind = q.get("okind");
  const objectKind: NodeKind = OBJECT_KINDS.includes(okind ?? "") ? (okind as NodeKind) : d.engine === "redis" ? "rediskey" : d.engine === "mongodb" ? "collection" : d.engine === "kafka" ? "topic" : "table";
  if (kind === "ddl") openTab({ kind: "ddl", ds: d.id, ns, object, objectKind });
  else {
    openTab({
      kind: "data", ds: d.id, ns, object, objectKind,
      filter: q.get("filter") ?? "", order: q.get("order") ?? "", projection: q.get("projection") ?? "", page: Math.max(0, Number(q.get("page") ?? 1) - 1),
      ...(q.get("size") ? { size: Number(q.get("size")) } : {}),
    });
  }
}

export async function init() {
  api<{ shells: Shell[]; default: string }>("terminal/shells").then((r) => set({ shells: r.shells, defaultShell: r.default }), () => {});
  try {
    const datasources = await api<DataSource[]>("datasources");
    set((s) => ({ datasources, tabs: s.tabs.filter((t) => datasources.some((d) => d.id === t.ds)) }));
    set((s) => ({ activeId: s.tabs.some((t) => t.id === s.activeId) ? s.activeId : s.tabs[0]?.id }));
    openFromUrl();
    setStatus(datasources.length ? `${datasources.length} data source${datasources.length > 1 ? "s" : ""}` : "No data sources configured — pass URIs on the command line, DBJACK_DATASOURCE_<NAME> or a config file");
  } catch (e) {
    set({ dsError: String((e as Error).message) });
  }
  const sync = () => {
    const s = get();
    const t = s.tabs.find((x) => x.id === s.activeId);
    const url = t ? tabUrl(t) : basePath + "/";
    if (url !== location.pathname + location.search) history.replaceState(null, "", url);
  };
  useStore.subscribe((s, p) => {
    if (s.activeId !== p.activeId || s.tabs !== p.tabs) sync();
  });
  sync();
  // Keep tab sessions alive; the server closes sessions 5 minutes after the page goes away.
  setInterval(() => {
    const ids = get().tabs.map((t) => sessionOf(t.id));
    if (ids.length) api("sessions/ping", { ids }).catch(() => {});
  }, 60_000);
}

/** Runs a script in a private one-off session; logs the outcome. */
export async function runOneOff(d: DataSource, ns: string[], text: string): Promise<boolean> {
  setStatus(`Executing in ${dsLabel(d)}…`);
  try {
    const resp = await api<{ results: Result[] }>("exec", { session: "", ds: d.id, ns, tx: "auto", text, mode: "all", pageSize: 100, onError: "stop", cursor: 0, selFrom: 0, selTo: 0 });
    const prompt = (ns.filter(Boolean).join(".") || dsLabel(d)) + ">";
    log(resp.results.flatMap((r) => [
      { kind: "stmt" as const, text: `${prompt} ${r.statement}` },
      ...(r.messages ?? []).map((m) => ({ kind: "warn" as const, text: `[${m.level}] ${m.text}` })),
      r.error ? { kind: "error" as const, text: r.error } : { kind: "info" as const, text: r.affected != null ? `${r.affected} row(s) affected in ${r.ms} ms` : `completed in ${r.ms} ms` },
    ]));
    const failed = resp.results.some((r) => r.error);
    invalidateTree(d.id);
    if (d.engine === "redis") useStore.setState((s) => ({ redisScan: Object.fromEntries(Object.entries(s.redisScan).filter(([k]) => !k.startsWith(d.id + "/"))) }));
    setStatus(failed ? "Execution failed — see Output" : `Executed · ${now()}`);
    return !failed;
  } catch (e) {
    log([{ kind: "error", text: (e as Error).message }]);
    setStatus("Execution failed — see Output");
    return false;
  }
}