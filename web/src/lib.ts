import { clsx, type ClassValue } from "clsx";
import type { CSSProperties } from "react";
import { twMerge } from "tailwind-merge";

export const cn = (...v: ClassValue[]) => twMerge(clsx(v));

export type Engine = "mysql" | "postgres" | "sqlite" | "sqlserver" | "oracle" | "elasticsearch" | "mongodb" | "redis" | "kafka";
export type Color = "red" | "orange" | "yellow" | "green" | "blue" | "purple";

export interface DataSource {
  id: string;
  name: string;
  color?: Color;
  engine: Engine;
  host: string;
  display: string;
  source: string;
  defaultNamespace?: string;
}

export type BinCell = { $bin: string; size: number; $trunc?: boolean };
export type StrCell = { $str: string; size: number; $trunc: true };
export type Cell = string | number | boolean | null | BinCell | StrCell | { $default: true } | Record<string, unknown> | unknown[];

export interface Column {
  name: string;
  type: string;
  key?: boolean;
  nullable?: boolean;
  default?: string;
}

export type NodeKind =
  | "datasource" | "database" | "schema" | "folder" | "table" | "view" | "matview" | "routine"
  | "trigger" | "event" | "sequence" | "type" | "collection" | "column" | "index" | "key" | "fk" | "check"
  | "redisdb" | "prefix" | "rediskey" | "more" | "topic" | "group";

export interface TreeNode {
  kind: NodeKind;
  name: string;
  ns: string[];
  object?: string;
  detail?: string;
  hover?: string;
  leaf?: boolean;
  children?: TreeNode[];
}

export interface Message {
  level: string;
  text: string;
}

export interface Result {
  statement: string;
  line: number;
  ns?: string[];
  columns?: Column[];
  rows?: Cell[][];
  docs?: unknown[];
  reply?: unknown;
  hasReply?: boolean;
  hasMore?: boolean;
  refetchable?: boolean;
  affected?: number;
  tag?: string;
  ms: number;
  messages?: Message[];
  error?: string;
  errorLine?: number;
  ddl?: boolean;
  edit?: { ns: string[]; object: string; key: string[] };
  explain?: boolean;
}

export interface TableInfo {
  kind: string;
  comment?: string;
  columns: { name: string; type: string; nullable: boolean; default?: string; comment?: string; pk?: boolean; extra?: string; identity?: string; generated?: boolean }[];
  indexes: { name: string; columns: string[]; unique: boolean; primary?: boolean; def?: string }[];
  fks: { name: string; columns: string[]; refSchema?: string; refTable: string; refColumns: string[]; onUpdate?: string; onDelete?: string }[];
  checks: { name: string; expr: string }[];
  triggers: { name: string; def?: string }[];
  options: Record<string, string>;
  partition?: string;
}

export const isSql = (e: Engine) => e === "mysql" || e === "postgres" || e === "sqlite" || e === "sqlserver" || e === "oracle" || e === "elasticsearch";

/** Elasticsearch is queried through ES SQL, which cannot write. */
export const readOnly = (e: Engine) => e === "elasticsearch";

/** Engines whose databases hold schemas (database › schema › objects). */
export const dbSchemas = (e: Engine) => e === "postgres" || e === "sqlserver";

export const engineLabel: Record<Engine, string> = { mysql: "MySQL", postgres: "PostgreSQL", sqlite: "SQLite", sqlserver: "SQL Server", oracle: "Oracle", elasticsearch: "Elasticsearch", mongodb: "MongoDB", redis: "Redis", kafka: "Kafka" };

/** Namespace depth used by deep links: MySQL {db} · PG / SQL Server {db}/{schema} · SQLite / Oracle {schema} · Elasticsearch {cluster} · Mongo {db} · Redis {dbIndex} · Kafka none. */
export const nsDepth: Record<Engine, number> = { mysql: 1, postgres: 2, sqlite: 1, sqlserver: 2, oracle: 1, elasticsearch: 1, mongodb: 1, redis: 1, kafka: 0 };

export const colorTint: Record<Color, string> = {
  red: "rgba(232, 72, 85, 0.13)",
  orange: "rgba(240, 140, 50, 0.13)",
  yellow: "rgba(230, 200, 40, 0.15)",
  green: "rgba(80, 180, 90, 0.13)",
  blue: "rgba(60, 130, 240, 0.13)",
  purple: "rgba(160, 100, 230, 0.13)",
};
export const colorSolid: Record<Color, string> = { red: "#e84855", orange: "#f08c32", yellow: "#e6c828", green: "#50b45a", blue: "#3c82f0", purple: "#a064e6" };

export const dsLabel = (d: DataSource) => d.name || d.host;

export class ApiError extends Error {}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch("api/" + path, body === undefined ? { signal } : { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal });
  const text = await r.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ApiError(text || r.statusText);
  }
  if (!r.ok) throw new ApiError((data as { error?: string })?.error ?? r.statusText);
  return data as T;
}

export const now = () => new Date().toLocaleTimeString([], { hour12: false });

export const human = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);

export function b64bytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Extended JSON scalar → shell-style text (ObjectId("…"), ISODate("…"), …), or undefined if not special. */
export function extText(v: Record<string, unknown>): string | undefined {
  if ("$oid" in v) return `ObjectId("${v.$oid}")`;
  if ("$date" in v) {
    const d = v.$date as unknown;
    const s = typeof d === "string" ? d : isObj(d) && "$numberLong" in d ? new Date(Number(d.$numberLong)).toISOString() : String(d);
    return `ISODate("${s}")`;
  }
  if ("$numberLong" in v) return `NumberLong("${v.$numberLong}")`;
  if ("$numberDecimal" in v) return `NumberDecimal("${v.$numberDecimal}")`;
  if ("$numberDouble" in v) return String(v.$numberDouble);
  if ("$numberInt" in v) return String(v.$numberInt);
  if ("$binary" in v) {
    const b = v.$binary as { base64: string; subType: string };
    if (b.subType === "04") {
      const hex = Array.from(b64bytes(b.base64), (x) => x.toString(16).padStart(2, "0")).join("");
      return `UUID("${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}")`;
    }
    return `BinData(${parseInt(b.subType, 16)}, "${b.base64}")`;
  }
  if ("$regularExpression" in v) {
    const r = v.$regularExpression as { pattern: string; options: string };
    return `/${r.pattern}/${r.options}`;
  }
  if ("$timestamp" in v) {
    const t = v.$timestamp as { t: number; i: number };
    return `Timestamp(${t.t}, ${t.i})`;
  }
  if ("$minKey" in v) return "MinKey";
  if ("$maxKey" in v) return "MaxKey";
  if ("$symbol" in v) return String(v.$symbol);
  return undefined;
}

export const isExt = (v: unknown) => isObj(v) && Object.keys(v).length >= 1 && Object.keys(v).every((k) => k.startsWith("$")) && extText(v) !== undefined;

export function cellText(v: Cell | undefined): string {
  if (v === null || v === undefined) return "<null>";
  if (typeof v !== "object") return String(v);
  if (Array.isArray(v)) return JSON.stringify(v);
  if ("$default" in v) return "<default>";
  if ("$bin" in v) {
    const b = v as BinCell;
    const bytes = b64bytes(b.$bin);
    const hex = Array.from(bytes.slice(0, 24), (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
    return `0x${hex}${b.size > 24 ? `… (${human(b.size)})` : ""}`;
  }
  if ("$str" in v) return (v as StrCell).$str.slice(0, 2000) + "…";
  const e = extText(v);
  if (e !== undefined) return e;
  return JSON.stringify(v);
}

/** Full text of a cell (for copy / value editor). */
export function cellFull(v: Cell | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object" && !Array.isArray(v) && "$str" in v) return (v as StrCell).$str;
  if (typeof v === "object" && !Array.isArray(v) && "$bin" in v) return new TextDecoder().decode(b64bytes((v as BinCell).$bin));
  return cellText(v);
}

export const quoteIdent = (e: Engine, s: string) => (e === "mysql" ? `\`${s.replace(/`/g, "``")}\`` : e === "sqlserver" ? `[${s.replace(/]/g, "]]")}]` : `"${s.replace(/"/g, '""')}"`);

export function qualified(e: Engine, ns: string[], object: string) {
  const q = quoteIdent(e, object);
  if ((e === "mysql" || e === "oracle") && ns[0]) return `${quoteIdent(e, ns[0])}.${q}`;
  if (dbSchemas(e) && ns[1]) return `${quoteIdent(e, ns[1])}.${q}`;
  if (e === "sqlite" && ns[0] && ns[0] !== "main") return `${quoteIdent(e, ns[0])}.${q}`;
  return q;
}

export function sqlLiteral(e: Engine, v: Cell): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return e === "postgres" ? String(v) : v ? "1" : "0";
  if (typeof v === "object" && !Array.isArray(v) && "$default" in v) return "DEFAULT";
  const s = typeof v === "string" ? v : cellFull(v);
  return `${e === "sqlserver" ? "N" : ""}'${(e === "mysql" ? s.replace(/\\/g, "\\\\") : s).replace(/'/g, "''")}'`;
}

// ---------- Live Templates ----------

export interface LiveTemplate {
  abbr: string;
  description: string;
  text: string;
  engine: Engine | "sql";
}

export const BUILTIN_TEMPLATES: LiveTemplate[] = [
  { engine: "sql", abbr: "sel", description: "SELECT * FROM table", text: "SELECT * FROM $table$;" },
  { engine: "sql", abbr: "selw", description: "SELECT with WHERE", text: "SELECT * FROM $table$ WHERE $condition$;" },
  { engine: "sql", abbr: "ins", description: "INSERT INTO table", text: "INSERT INTO $table$ ($columns$) VALUES ($values$);" },
  { engine: "sql", abbr: "upd", description: "UPDATE table", text: "UPDATE $table$ SET $column$ = $value$ WHERE $condition$;" },
  { engine: "mysql", abbr: "proc", description: "Process list", text: "SELECT id, user, host, db, command, time, state, info\nFROM information_schema.processlist\nORDER BY time DESC;" },
  { engine: "mysql", abbr: "kill", description: "Kill query", text: "KILL QUERY $id$;" },
  { engine: "mysql", abbr: "tsize", description: "Table size ranking", text: "SELECT table_schema, table_name,\n       round((data_length + index_length) / 1024 / 1024, 1) AS size_mb, table_rows\nFROM information_schema.tables\nORDER BY size_mb DESC\nLIMIT 20;" },
  { engine: "mysql", abbr: "grants", description: "Grants of a user", text: "SHOW GRANTS FOR '$user$'@'$host$';" },
  { engine: "mysql", abbr: "users", description: "Accounts", text: "SELECT user, host, account_locked FROM mysql.user ORDER BY user;" },
  { engine: "mysql", abbr: "vars", description: "Server variables", text: "SHOW GLOBAL VARIABLES LIKE '%$name$%';" },
  { engine: "mysql", abbr: "status", description: "Server status", text: "SHOW GLOBAL STATUS LIKE '%$name$%';" },
  { engine: "mysql", abbr: "optimize", description: "ANALYZE / OPTIMIZE table", text: "ANALYZE TABLE $table$;\nOPTIMIZE TABLE $table$;" },
  { engine: "mysql", abbr: "findval", description: "Columns to search a value in", text: "SELECT table_name, column_name, data_type\nFROM information_schema.columns\nWHERE table_schema = DATABASE() AND data_type IN ('varchar', 'text', 'char');" },
  { engine: "postgres", abbr: "act", description: "Active sessions and lock waits", text: "SELECT pid, usename, state, wait_event_type, wait_event, now() - query_start AS duration, query\nFROM pg_stat_activity\nWHERE state <> 'idle'\nORDER BY duration DESC;" },
  { engine: "postgres", abbr: "locks", description: "Blocked and blocking sessions", text: "SELECT blocked.pid AS blocked_pid, blocking.pid AS blocking_pid, blocked.query AS blocked_query, blocking.query AS blocking_query\nFROM pg_stat_activity blocked\nJOIN pg_stat_activity blocking ON blocking.pid = ANY (pg_blocking_pids(blocked.pid));" },
  { engine: "postgres", abbr: "term", description: "Terminate session", text: "SELECT pg_terminate_backend($pid$);" },
  { engine: "postgres", abbr: "bloat", description: "Table bloat (dead tuples)", text: "SELECT relname, n_live_tup, n_dead_tup,\n       round(n_dead_tup * 100.0 / nullif(n_live_tup + n_dead_tup, 0), 1) AS dead_pct\nFROM pg_stat_user_tables\nORDER BY n_dead_tup DESC;" },
  { engine: "postgres", abbr: "idxuse", description: "Index usage", text: "SELECT relname, indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) AS size\nFROM pg_stat_user_indexes\nORDER BY idx_scan;" },
  { engine: "postgres", abbr: "tsize", description: "Table size ranking", text: "SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) AS total\nFROM pg_catalog.pg_statio_user_tables\nORDER BY pg_total_relation_size(relid) DESC\nLIMIT 20;" },
  { engine: "postgres", abbr: "roles", description: "Roles and grants", text: "SELECT grantee, table_schema, table_name, privilege_type\nFROM information_schema.role_table_grants\nWHERE grantee = '$role$';" },
  { engine: "postgres", abbr: "vac", description: "VACUUM / REINDEX", text: "VACUUM (ANALYZE, VERBOSE) $table$;\nREINDEX TABLE $table$;" },
  { engine: "postgres", abbr: "settings", description: "Server settings", text: "SELECT name, setting, unit, source FROM pg_settings WHERE name LIKE '%$name$%';" },
  { engine: "sqlite", abbr: "pragma", description: "Common PRAGMAs", text: "PRAGMA journal_mode;\nPRAGMA foreign_keys;\nPRAGMA page_size;\nPRAGMA page_count;" },
  { engine: "sqlite", abbr: "check", description: "integrity_check", text: "PRAGMA integrity_check;" },
  { engine: "sqlite", abbr: "vacuum", description: "VACUUM", text: "VACUUM;" },
  { engine: "sqlserver", abbr: "proc", description: "Active requests", text: "SELECT r.session_id, s.login_name, s.host_name, DB_NAME(r.database_id) AS db, r.status, r.command, r.wait_type, r.total_elapsed_time, t.text\nFROM sys.dm_exec_requests r\nJOIN sys.dm_exec_sessions s ON s.session_id = r.session_id\nCROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t\nWHERE r.session_id <> @@SPID\nORDER BY r.total_elapsed_time DESC;" },
  { engine: "sqlserver", abbr: "locks", description: "Blocked sessions", text: "SELECT session_id, blocking_session_id, wait_type, wait_time, wait_resource\nFROM sys.dm_exec_requests\nWHERE blocking_session_id <> 0;" },
  { engine: "sqlserver", abbr: "kill", description: "Kill session", text: "KILL $spid$;" },
  { engine: "sqlserver", abbr: "tsize", description: "Table size ranking", text: "SELECT s.name AS schema_name, t.name AS table_name, SUM(p.rows) AS row_count, SUM(a.total_pages) * 8 / 1024 AS size_mb\nFROM sys.tables t\nJOIN sys.schemas s ON s.schema_id = t.schema_id\nJOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)\nJOIN sys.allocation_units a ON a.container_id = p.partition_id\nGROUP BY s.name, t.name\nORDER BY size_mb DESC;" },
  { engine: "sqlserver", abbr: "grants", description: "Permissions of a principal", text: "SELECT pr.name, pe.permission_name, pe.state_desc, OBJECT_NAME(pe.major_id) AS object_name\nFROM sys.database_permissions pe\nJOIN sys.database_principals pr ON pr.principal_id = pe.grantee_principal_id\nWHERE pr.name = N'$user$';" },
  { engine: "sqlserver", abbr: "users", description: "Database principals", text: "SELECT name, type_desc, default_schema_name, create_date\nFROM sys.database_principals\nWHERE type IN ('S', 'U', 'G', 'E', 'X')\nORDER BY name;" },
  { engine: "sqlserver", abbr: "config", description: "Server configuration", text: "SELECT name, value_in_use, description FROM sys.configurations WHERE name LIKE N'%$name$%';" },
  { engine: "sqlserver", abbr: "stats", description: "UPDATE STATISTICS / rebuild indexes", text: "UPDATE STATISTICS $table$;\nALTER INDEX ALL ON $table$ REBUILD;" },
  { engine: "oracle", abbr: "sess", description: "User sessions", text: "SELECT sid, serial#, username, status, machine, program, sql_id, last_call_et\nFROM v$session\nWHERE type = 'USER'\nORDER BY last_call_et DESC;" },
  { engine: "oracle", abbr: "locks", description: "Blocked sessions", text: "SELECT sid, serial#, username, blocking_session, event, seconds_in_wait\nFROM v$session\nWHERE blocking_session IS NOT NULL;" },
  { engine: "oracle", abbr: "kill", description: "Kill session", text: "ALTER SYSTEM KILL SESSION '$sid$,$serial$' IMMEDIATE;" },
  { engine: "oracle", abbr: "tsize", description: "Segment size ranking", text: "SELECT segment_name, segment_type, ROUND(bytes / 1024 / 1024, 1) AS size_mb\nFROM user_segments\nORDER BY bytes DESC\nFETCH FIRST 20 ROWS ONLY;" },
  { engine: "oracle", abbr: "grants", description: "Grants of a user", text: "SELECT grantee, owner, table_name, privilege FROM all_tab_privs WHERE grantee = '$user$';\nSELECT * FROM user_role_privs;" },
  { engine: "oracle", abbr: "params", description: "Parameters", text: "SELECT name, value, description FROM v$parameter WHERE name LIKE '%$name$%';" },
  { engine: "oracle", abbr: "invalid", description: "Invalid objects", text: "SELECT object_name, object_type FROM user_objects WHERE status = 'INVALID';" },
  { engine: "oracle", abbr: "stats", description: "Gather table statistics", text: "BEGIN\n  DBMS_STATS.GATHER_TABLE_STATS(USER, '$table$');\nEND;\n/" },
  { engine: "elasticsearch", abbr: "tables", description: "Indices and aliases", text: "SHOW TABLES;" },
  { engine: "elasticsearch", abbr: "cols", description: "Columns of an index", text: "SHOW COLUMNS IN \"$index$\";" },
  { engine: "elasticsearch", abbr: "funcs", description: "SQL functions", text: "SHOW FUNCTIONS;" },
  { engine: "elasticsearch", abbr: "top", description: "Top values of a field", text: "SELECT $field$, COUNT(*) AS n\nFROM \"$index$\"\nGROUP BY $field$\nORDER BY n DESC\nLIMIT 20;" },
  { engine: "elasticsearch", abbr: "match", description: "Full-text match", text: "SELECT *\nFROM \"$index$\"\nWHERE MATCH($field$, '$text$')\nLIMIT 20;" },
  { engine: "mongodb", abbr: "curop", description: "currentOp", text: "db.adminCommand({ currentOp: 1, active: true })" },
  { engine: "mongodb", abbr: "kill", description: "killOp", text: "db.adminCommand({ killOp: 1, op: $opid$ })" },
  { engine: "mongodb", abbr: "dbstats", description: "dbStats", text: "db.runCommand({ dbStats: 1 })" },
  { engine: "mongodb", abbr: "stats", description: "collStats", text: "db.runCommand({ collStats: '$collection$' })" },
  { engine: "mongodb", abbr: "idxstats", description: "$indexStats", text: "db.$collection$.aggregate([{ $indexStats: {} }])" },
  { engine: "mongodb", abbr: "profiler", description: "Profiler (slow operations)", text: "db.runCommand({ profile: 1, slowms: 100 })\ndb.system.profile.find().sort({ ts: -1 }).limit(20)" },
  { engine: "mongodb", abbr: "user", description: "createUser", text: "db.runCommand({ createUser: '$user$', pwd: '$password$', roles: ['readWrite'] })" },
  { engine: "mongodb", abbr: "collmod", description: "collMod", text: "db.runCommand({ collMod: '$collection$', validationLevel: 'moderate' })" },
  { engine: "mongodb", abbr: "idx", description: "createIndex", text: "db.$collection$.createIndex({ $field$: 1 })" },
  { engine: "redis", abbr: "info", description: "INFO", text: "INFO $section$" },
  { engine: "redis", abbr: "slow", description: "SLOWLOG GET", text: "SLOWLOG GET 20" },
  { engine: "redis", abbr: "clients", description: "CLIENT LIST", text: "CLIENT LIST" },
  { engine: "redis", abbr: "bigkeys", description: "Memory of a key", text: "MEMORY USAGE $key$" },
  { engine: "redis", abbr: "acl", description: "ACL LIST", text: "ACL LIST" },
  { engine: "redis", abbr: "config", description: "CONFIG GET", text: "CONFIG GET $pattern$" },
  { engine: "redis", abbr: "scan", description: "SCAN with MATCH", text: "SCAN 0 MATCH $pattern$ COUNT 1000" },
];

export const templatesFor = (e: Engine, custom: LiveTemplate[]) => [...BUILTIN_TEMPLATES, ...custom].filter((t) => t.engine === e || (t.engine === "sql" && isSql(e) && !readOnly(e)));

export function defaultConsoleText(e: Engine): string {
  return e === "mongodb" ? "db.getCollectionNames()\n" : e === "redis" ? "PING\n" : "";
}

export const tintStyle = (d?: DataSource): CSSProperties | undefined => (d?.color ? { backgroundImage: `linear-gradient(${colorTint[d.color]}, ${colorTint[d.color]})` } : undefined);