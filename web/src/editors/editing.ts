import type { Cell, Column } from "../lib";
import { extText, isObj } from "../lib";

export interface Pending {
  edits: Record<string, Cell>; // "row:col"
  added: Cell[][];
  deleted: number[];
}

export const EMPTY_PENDING: Pending = { edits: {}, added: [], deleted: [] };

export function pendingCount(p: Pending) {
  return Object.keys(p.edits).length + p.added.length + p.deleted.length;
}

/** Builds the submit payload: key values come from the original rows. */
export function buildChanges(columns: Column[], key: string[], base: Cell[][], p: Pending) {
  const keyCols = key.length ? key : columns.map((c) => c.name);
  const idx = (name: string) => columns.findIndex((c) => c.name === name);
  const keyOf = (r: number) => Object.fromEntries(keyCols.map((k) => [k, base[r][idx(k)]]));
  const byRow: Record<number, Record<string, Cell>> = {};
  for (const [k, v] of Object.entries(p.edits)) {
    const [r, c] = k.split(":").map(Number);
    if (r < base.length && !p.deleted.includes(r)) (byRow[r] ??= {})[columns[c].name] = v;
  }
  const inserts = p.added
    .map((row, i) => (p.deleted.includes(base.length + i) ? null : Object.fromEntries(columns.map((c, ci) => {
      const k = `${base.length + i}:${ci}`;
      return [c.name, k in p.edits ? p.edits[k] : row[ci]];
    }).filter(([, v]) => v !== undefined))))
    .filter(Boolean);
  return {
    updates: Object.entries(byRow).map(([r, set]) => ({ key: keyOf(Number(r)), set })),
    inserts,
    deletes: p.deleted.filter((r) => r < base.length).map((r) => ({ key: keyOf(r) })),
  };
}

/** Table view of MongoDB documents: sampled, flattened columns. */
export function flattenDocs(docs: unknown[]): { columns: Column[]; rows: Cell[][] } {
  const keys: string[] = [];
  const flat = docs.map((d) => {
    const out: Record<string, Cell> = {};
    const walk = (o: Record<string, unknown>, prefix: string) => {
      for (const [k, v] of Object.entries(o)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (isObj(v) && extText(v) === undefined) walk(v, key);
        else {
          if (!keys.includes(key)) keys.push(key);
          out[key] = v as Cell;
        }
      }
    };
    if (isObj(d)) walk(d, "");
    return out;
  });
  return { columns: keys.map((k) => ({ name: k, type: "", key: k === "_id" })), rows: flat.map((r) => keys.map((k) => (k in r ? r[k] : undefined) as Cell)) };
}

/** Converts an edited Mongo cell back to extended JSON. */
export function toExt(v: Cell, original: Cell): Cell {
  if (typeof v !== "string") return v;
  const m = v.match(/^ObjectId\("([0-9a-fA-F]{24})"\)$/);
  if (m) return { $oid: m[1] };
  const dt = v.match(/^ISODate\("(.+)"\)$/);
  if (dt) return { $date: dt[1] };
  const nl = v.match(/^NumberLong\("?(-?\d+)"?\)$/);
  if (nl) return { $numberLong: nl[1] };
  const nd = v.match(/^NumberDecimal\("(.+)"\)$/);
  if (nd) return { $numberDecimal: nd[1] };
  if (typeof original === "number" && v.trim() !== "" && !isNaN(Number(v))) return Number(v);
  if (Array.isArray(original) || (isObj(original) && extText(original) === undefined)) {
    try { return JSON.parse(v); } catch { /* keep as string */ }
  }
  return v;
}