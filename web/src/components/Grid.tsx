import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, Braces, Calendar, ChevronDown, ChevronUp, Hash, KeyRound, Search, Type, X } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BinCell, Cell, Column } from "../lib";
import { b64bytes, cellFull, cellText, cn, extText, human, isObj } from "../lib";
import { setStatus } from "../store";
import { Button, CM, IconButton, Modal } from "./ui";

export type Extractor = "TSV" | "CSV" | "JSON" | "SQL Insert" | "Markdown" | "One-Row";
export const EXTRACTORS: Extractor[] = ["TSV", "CSV", "JSON", "SQL Insert", "Markdown", "One-Row"];

const sqlLit = (v: Cell) => (v === null ? "NULL" : typeof v === "number" || typeof v === "boolean" ? String(v) : `'${cellFull(v).replace(/'/g, "''")}'`);
const csvLit = (v: Cell) => { const s = v === null ? "" : cellFull(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const jsonVal = (v: Cell) => (isObj(v) && ("$str" in v || "$bin" in v) ? cellFull(v) : v);

export function extract(fmt: Extractor, cols: string[], rows: Cell[][], table = "my_table"): string {
  switch (fmt) {
    case "TSV": return rows.map((r) => r.map((v) => (v === null ? "" : cellFull(v))).join("\t")).join("\n");
    case "CSV": return [cols.map(csvLit).join(","), ...rows.map((r) => r.map(csvLit).join(","))].join("\n");
    case "JSON": return JSON.stringify(rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, jsonVal(r[i])]))), null, 2);
    case "SQL Insert": return rows.map((r) => `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${r.map(sqlLit).join(", ")});`).join("\n");
    case "Markdown": return [`| ${cols.join(" | ")} |`, `|${cols.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map((v) => cellText(v).replace(/\|/g, "\\|")).join(" | ")} |`)].join("\n");
    case "One-Row": return rows.flat().map(sqlLit).join(", ");
  }
}

export function copyText(text: string, what: string) {
  const p = navigator.clipboard?.writeText(text);
  if (!p) {
    setStatus("Clipboard unavailable — copy manually (HTTPS or localhost required)");
    return;
  }
  p.then(() => setStatus(`Copied ${what} to clipboard`), () => setStatus(`Copy failed — ${what} not copied`));
}

function TypeIcon({ col }: { col: Column }) {
  const t = col.type.toLowerCase();
  const cls = "size-3.5 shrink-0 text-muted";
  if (col.key) return <KeyRound className={cn(cls, "text-[#e6b450]")} />;
  if (/int|dec|num|float|double|real|serial/.test(t)) return <Hash className={cls} />;
  if (/time|date/.test(t)) return <Calendar className={cls} />;
  if (/json/.test(t)) return <Braces className={cls} />;
  return <Type className={cls} />;
}

/** Splits cell text into highlighted parts for Find on Current Page. */
function FindMark({ text, re }: { text: string; re: RegExp | null }) {
  if (!re) return <>{text}</>;
  re.lastIndex = 0;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (!m[0].length) break;
    parts.push(text.slice(last, i), <mark key={i} className="rounded-sm bg-[#e6b450]/55 text-fg">{m[0]}</mark>);
    last = i + m[0].length;
  }
  return parts.length ? <>{parts}{text.slice(last)}</> : <>{text}</>;
}

function findPattern(query: string, regex: boolean, caseSensitive: boolean): { re: RegExp | null; bad: boolean } {
  if (!query) return { re: null, bad: false };
  try {
    const src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return { re: new RegExp(src, caseSensitive ? "g" : "gi"), bad: false };
  } catch {
    return { re: null, bad: true };
  }
}

type AggKey = "count" | "sum" | "avg" | "median" | "min" | "max";
const AGGS: { key: AggKey; label: string }[] = [
  { key: "count", label: "Count" }, { key: "sum", label: "Sum" }, { key: "avg", label: "Avg" },
  { key: "median", label: "Median" }, { key: "min", label: "Min" }, { key: "max", label: "Max" },
];

/** Built-in aggregations over the selected cells; numeric stats use only numeric values. */
function aggregate(cells: Cell[]): Record<AggKey, number | null> {
  const nums: number[] = [];
  for (const v of cells) {
    if (typeof v === "number" && Number.isFinite(v)) nums.push(v);
    else if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) nums.push(Number(v));
  }
  if (!nums.length) return { count: cells.length, sum: null, avg: null, median: null, min: null, max: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    count: cells.length, sum, avg: sum / nums.length,
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    min: sorted[0], max: sorted[sorted.length - 1],
  };
}

const aggText = (n: number | null) => n === null ? "—" : Number(n.toPrecision(12)).toLocaleString();
const aggRaw = (n: number | null) => n === null ? "" : String(Number(n.toPrecision(12)));

type Sel = { r0: number; c0: number; r1: number; c1: number };
const norm = (s: Sel) => ({ rMin: Math.min(s.r0, s.r1), rMax: Math.max(s.r0, s.r1), cMin: Math.min(s.c0, s.c1), cMax: Math.max(s.c0, s.c1) });

export interface GridProps {
  loadFull?: (r: number, c: number) => Promise<Cell>;
  columns: Column[];
  rowCount: number;
  getCell: (r: number, c: number) => Cell;
  rowOffset?: number;
  rowStatus?: (r: number) => "added" | "deleted" | undefined;
  isModified?: (r: number, c: number) => boolean;
  onEdit?: (r: number, c: number, v: Cell) => void;
  sort?: { col: string; dir: "asc" | "desc" } | null;
  onSort?: (col: string) => void;
  menu?: (r: number, c: number, sel: { rows: number[]; cols: number[] }) => ReactNode;
  onSelectionChange?: (rows: number[]) => void;
  table?: string;
}

export function Grid(p: GridProps) {
  const { columns, rowCount, getCell } = p;
  const scroller = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<number[]>([]);
  const [sel, setSel] = useState<Sel | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; value: string } | null>(null);
  const [valueEditor, setValueEditor] = useState<{ r: number; c: number } | null>(null);
  const dragging = useRef(false);
  const [hidden, setHidden] = useState<number[]>([]);
  const [headerMenu, setHeaderMenu] = useState<number | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [findRegex, setFindRegex] = useState(false);
  const [findCase, setFindCase] = useState(false);
  const [filterRows, setFilterRows] = useState(false);
  const [findHit, setFindHit] = useState(0);
  const findRef = useRef<HTMLInputElement>(null);

  const deferredFind = useDeferredValue(findText);
  const pattern = useMemo(() => findPattern(deferredFind, findRegex, findCase), [deferredFind, findRegex, findCase]);
  /** Every matching cell in the current page, in the parent's row space. */
  const hits = useMemo(() => {
    if (!findOpen || !pattern.re) return [] as { r: number; c: number }[];
    const re = pattern.re;
    const out: { r: number; c: number }[] = [];
    for (let r = 0; r < rowCount; r++) {
      for (let c = 0; c < columns.length; c++) {
        re.lastIndex = 0;
        if (re.test(cellText(getCell(r, c)))) out.push({ r, c });
      }
    }
    return out;
  }, [findOpen, pattern, rowCount, columns, getCell]);
  /** Find's "Filter rows": displayed row indexes into the parent's row space. */
  const visibleRows = useMemo(() => {
    if (!findOpen || !filterRows || !pattern.re) return null;
    return [...new Set(hits.map((h) => h.r))].sort((a, b) => a - b);
  }, [findOpen, filterRows, pattern, hits]);
  const displayCount = visibleRows ? visibleRows.length : rowCount;
  const at = (r: number) => visibleRows ? visibleRows[r] : r;
  const shownRow = (r: number) => visibleRows ? visibleRows.indexOf(r) : r;

  const goHit = (delta: number) => {
    if (!hits.length) return;
    const i = (findHit + delta + hits.length) % hits.length;
    setFindHit(i);
    const r = shownRow(hits[i].r);
    if (r < 0) return;
    setSel({ r0: r, c0: hits[i].c, r1: r, c1: hits[i].c });
    rv.scrollToIndex(r);
  };
  const openFind = (text?: string) => {
    setFindOpen(true);
    if (text !== undefined) setFindText(text);
    setFindHit(0);
    requestAnimationFrame(() => { findRef.current?.focus(); findRef.current?.select(); });
  };
  const closeFind = () => { setFindOpen(false); setFilterRows(false); };

  useEffect(() => {
    setHidden([]);
    setWidths(columns.map((col, c) => {
      let max = col.name.length * 7.5 + 44;
      for (let r = 0; r < Math.min(rowCount, 40); r++) max = Math.max(max, cellText(getCell(r, c)).length * 7.2 + 20);
      return Math.min(Math.max(max, 60), 320);
    }));
  }, [columns]); // eslint-disable-line react-hooks/exhaustive-deps

  const rv = useVirtualizer({ count: displayCount, getScrollElement: () => scroller.current, estimateSize: () => 24, overscan: 20 });
  const numW = Math.max(36, String(rowCount + (p.rowOffset ?? 0)).length * 8 + 16);
  const vis = columns.map((_, i) => i).filter((i) => !hidden.includes(i));
  const total = numW + vis.reduce((a, i) => a + (widths[i] ?? 100), 0);

  const range = sel ? norm(sel) : null;
  const selRows = useMemo(() => (range ? Array.from({ length: range.rMax - range.rMin + 1 }, (_, i) => range.rMin + i) : []), [range?.rMin, range?.rMax]); // eslint-disable-line react-hooks/exhaustive-deps
  const selCols = range ? Array.from({ length: range.cMax - range.cMin + 1 }, (_, i) => range.cMin + i).filter((c) => !hidden.includes(c)) : [];
  useEffect(() => p.onSelectionChange?.(selRows.map(at)), [selRows, visibleRows]); // eslint-disable-line react-hooks/exhaustive-deps

  const [aggregator, setAggregator] = useState<AggKey>("sum");
  const deferredSel = useDeferredValue(sel);
  /** Aggregations follow the selection with a slight delay so dragging stays smooth. */
  const agg = useMemo(() => {
    if (!deferredSel) return null;
    const rg = norm(deferredSel);
    const cols = columns.map((_, i) => i).filter((i) => !hidden.includes(i) && i >= rg.cMin && i <= rg.cMax);
    const cells: Cell[] = [];
    for (let r = rg.rMin; r <= rg.rMax && r < displayCount; r++) for (const c of cols) cells.push(getCell(at(r), c));
    return aggregate(cells);
  }, [deferredSel, displayCount, getCell, hidden, columns, visibleRows]); // eslint-disable-line react-hooks/exhaustive-deps
  const aggItems = AGGS.map((a) => ({ ...a, text: aggText(agg?.[a.key] ?? null), raw: aggRaw(agg?.[a.key] ?? null) }));
  const copyAgg = (key?: AggKey) => {
    const item = aggItems.find((a) => a.key === (key ?? aggregator));
    if (item?.raw) copyText(item.raw, `${item.label} of selection`);
  };

  const selected = (r: number, c: number) => !!range && r >= range.rMin && r <= range.rMax && c >= range.cMin && c <= range.cMax;
  const copyAs = (fmt: Extractor) => {
    if (!range) return;
    const rows = selRows.map((r) => selCols.map((c) => getCell(at(r), c)));
    copyText(extract(fmt, selCols.map((c) => columns[c].name), rows, p.table), `${rows.length} row(s) as ${fmt}`);
  };
  const startEdit = (r: number, c: number) => {
    if (!p.onEdit || p.rowStatus?.(at(r)) === "deleted") return;
    const v = getCell(at(r), c);
    if (isObj(v) && ("$bin" in v || "$trunc" in v)) return setValueEditor({ r, c });
    setEditing({ r, c, value: v === null ? "" : typeof v === "object" ? cellText(v) : String(v) });
  };
  const commitEdit = () => {
    if (!editing) return;
    const old = getCell(at(editing.r), editing.c);
    const v: Cell = typeof old === "number" && editing.value.trim() !== "" && !isNaN(Number(editing.value)) ? Number(editing.value) : typeof old === "boolean" && /^(true|false)$/.test(editing.value) ? editing.value === "true" : editing.value;
    const before = old === null ? "" : typeof old === "object" ? cellText(old) : String(old);
    if (before !== editing.value) p.onEdit!(at(editing.r), editing.c, v);
    setEditing(null);
    scroller.current?.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === "KeyF") { e.preventDefault(); openFind(sel ? cellFull(getCell(at(sel.r1), sel.c1)) : undefined); return; }
    if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === "KeyC") { e.preventDefault(); copyAgg(); return; }
    if (editing || !sel) return;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      const r = Math.min(Math.max(sel.r1 + dr, 0), displayCount - 1);
      const pos = Math.min(Math.max(vis.indexOf(sel.c1) + dc, 0), vis.length - 1);
      const c = vis[pos] ?? 0;
      setSel(e.shiftKey ? { ...sel, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c });
      rv.scrollToIndex(r);
    };
    if (e.key === "ArrowDown") move(1, 0);
    else if (e.key === "ArrowUp") move(-1, 0);
    else if (e.key === "ArrowLeft") move(0, -1);
    else if (e.key === "ArrowRight") move(0, 1);
    else if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); setValueEditor({ r: sel.r1, c: sel.c1 }); }
    else if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); startEdit(sel.r1, sel.c1); }
    else if ((e.metaKey || e.ctrlKey) && e.key === "c") { e.preventDefault(); copyAs("TSV"); }
    else if ((e.metaKey || e.ctrlKey) && e.key === "a") { e.preventDefault(); setSel({ r0: 0, c0: 0, r1: displayCount - 1, c1: columns.length - 1 }); }
  };

  const cellFromEvent = (e: React.MouseEvent) => {
    const el = (e.target as HTMLElement).closest("[data-r]") as HTMLElement | null;
    return el ? { r: Number(el.dataset.r), c: Number(el.dataset.c) } : null;
  };

  const resize = (c: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widths[c];
    const mv = (ev: MouseEvent) => setWidths((ws) => ws.map((w, i) => (i === c ? Math.max(40, w0 + ev.clientX - x0) : w)));
    const up = () => { window.removeEventListener("mousemove", mv); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", mv);
    window.addEventListener("mouseup", up);
  };

  return (
    <div className="flex h-full flex-col">
      {findOpen && (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line bg-panel px-2 text-[12px]">
          <Search className="size-3.5 shrink-0 text-muted" />
          <input
            ref={findRef}
            value={findText}
            onChange={(e) => { setFindText(e.target.value); setFindHit(0); }}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.preventDefault(); closeFind(); }
              else if (e.key === "Enter") { e.preventDefault(); goHit(e.shiftKey ? -1 : 1); }
            }}
            placeholder="Find in current page…"
            className="h-6 w-56 shrink-0 rounded-md border border-line bg-editor px-2 font-mono outline-none placeholder:text-muted focus:border-accent dark:border-[#4e5157]"
          />
          <button title="Match case" onClick={() => { setFindCase(!findCase); setFindHit(0); }} className={cn("h-6 shrink-0 rounded px-1.5 font-mono", findCase && "bg-selected")}>Aa</button>
          <button title="Regular expression" onClick={() => { setFindRegex(!findRegex); setFindHit(0); }} className={cn("h-6 shrink-0 rounded px-1.5 font-mono", findRegex && "bg-selected")}>.*</button>
          <label className="flex shrink-0 items-center gap-1 text-muted"><input type="checkbox" checked={filterRows} onChange={(e) => { setFilterRows(e.target.checked); setSel(null); }} />Filter rows</label>
          <span className={cn("shrink-0", pattern.bad ? "text-danger" : "text-muted")}>{pattern.bad ? "Invalid regex" : `${hits.length} matches`}</span>
          <IconButton title="Previous match (⇧⏎)" disabled={!hits.length} onClick={() => goHit(-1)}><ChevronUp /></IconButton>
          <IconButton title="Next match (⏎)" disabled={!hits.length} onClick={() => goHit(1)}><ChevronDown /></IconButton>
          <div className="flex-1" />
          <IconButton title="Close (Esc)" onClick={closeFind}><X /></IconButton>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
      <CM.Root>
        <CM.Trigger asChild>
          <div
            ref={scroller}
            tabIndex={0}
            onKeyDown={onKey}
            onContextMenu={(e) => { const hit = cellFromEvent(e); if (hit) setHeaderMenu(null); if (hit && !selected(hit.r, hit.c)) setSel({ r0: hit.r, c0: hit.c, r1: hit.r, c1: hit.c }); }}
            className="relative h-full min-h-0 overflow-auto bg-editor font-mono text-[12.5px] outline-none"
          >
            <div style={{ width: total, height: rv.getTotalSize() + 26 }} className="relative">
              <div className="sticky top-0 z-10 flex h-6.5 border-b border-line bg-panel font-sans text-[12px]" style={{ width: total }}>
                <div style={{ width: numW }} className="sticky left-0 shrink-0 border-r border-line bg-panel" />
                {vis.map((c) => { const col = columns[c]; return (
                  <div
                    key={c}
                    style={{ width: widths[c] }}
                    title={`${col.name} ${col.type}`}
                    onClick={() => p.onSort?.(col.name)}
                    onContextMenu={() => setHeaderMenu(c)}
                    className="relative flex shrink-0 cursor-default items-center gap-1 border-r border-line px-2 hover:bg-hover"
                  >
                    <TypeIcon col={col} />
                    <span className="truncate font-medium">{col.name}</span>
                    {p.sort?.col === col.name && (p.sort.dir === "asc" ? <ArrowUp className="size-3 shrink-0 text-accent" /> : <ArrowDown className="size-3 shrink-0 text-accent" />)}
                    <div onMouseDown={(e) => resize(c, e)} onClick={(e) => e.stopPropagation()} className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize" />
                  </div>
                ); })}
              </div>
              {rv.getVirtualItems().map((vr) => {
                const r = vr.index;
                const src = at(r);
                const st = p.rowStatus?.(src);
                return (
                  <div
                    key={r}
                    className={cn("absolute top-0 left-0 flex h-6 border-b border-line/60", st === "added" && "bg-added", st === "deleted" && "bg-deleted line-through opacity-70")}
                    style={{ transform: `translateY(${vr.start + 26}px)`, width: total }}
                  >
                    <div
                      style={{ width: numW }}
                      onMouseDown={() => setSel({ r0: r, c0: 0, r1: r, c1: columns.length - 1 })}
                      className={cn("sticky left-0 z-[1] shrink-0 border-r border-line bg-panel pr-2 text-right leading-6 text-muted", selRows.includes(r) && "text-fg")}
                    >
                      {src + 1 + (p.rowOffset ?? 0)}
                    </div>
                    {vis.map((c) => {
                      const v = getCell(src, c);
                      const isEditing = editing?.r === r && editing.c === c;
                      return (
                        <div
                          key={c}
                          data-r={r}
                          data-c={c}
                          style={{ width: widths[c] }}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return;
                            dragging.current = true;
                            setSel(e.shiftKey && sel ? { ...sel, r1: r, c1: c } : { r0: r, c0: c, r1: r, c1: c });
                            const up = () => { dragging.current = false; window.removeEventListener("mouseup", up); };
                            window.addEventListener("mouseup", up);
                          }}
                          onMouseEnter={() => dragging.current && sel && setSel({ ...sel, r1: r, c1: c })}
                          onDoubleClick={() => startEdit(r, c)}
                          className={cn(
                            "relative shrink-0 truncate border-r border-line/60 px-2 leading-6",
                            typeof v === "number" && "text-right",
                            p.isModified?.(src, c) && "bg-modified",
                            selected(r, c) && "bg-selected",
                            (v === null || (isObj(v) && ("$bin" in v || "$default" in v))) && "text-muted italic",
                          )}
                        >
                          {isEditing ? (
                            <input
                              autoFocus
                              value={editing.value}
                              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                              onBlur={commitEdit}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter") commitEdit();
                                if (e.key === "Escape") { setEditing(null); scroller.current?.focus(); }
                              }}
                              className="absolute inset-0 border-2 border-accent bg-editor px-1.5 outline-none"
                            />
                          ) : (
                            <FindMark text={cellText(v)} re={findOpen ? pattern.re : null} />
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
            {displayCount === 0 && <div className="absolute inset-x-0 top-12 text-center font-sans text-muted">No rows</div>}
          </div>
        </CM.Trigger>
        <CM.Content>
          {headerMenu !== null && columns[headerMenu] && (
            <>
              <CM.Item onSelect={() => setHidden([...hidden, headerMenu])} disabled={vis.length < 2}>Hide Column “{columns[headerMenu].name}”</CM.Item>
              {hidden.length > 0 && <CM.Item onSelect={() => setHidden([])}>Show All Columns ({hidden.length} hidden)</CM.Item>}
              <CM.Sep />
            </>
          )}
          {headerMenu === null && hidden.length > 0 && <><CM.Item onSelect={() => setHidden([])}>Show All Columns ({hidden.length} hidden)</CM.Item><CM.Sep /></>}
          <CM.Item shortcut="⌥⌘F" onSelect={() => openFind(sel ? cellFull(getCell(at(sel.r1), sel.c1)) : undefined)}>Find…</CM.Item>
          <CM.Sep />
          <CM.Item shortcut="⌘C" onSelect={() => copyAs("TSV")} disabled={!sel}>Copy</CM.Item>
          <CM.Sub label="Copy As">
            {EXTRACTORS.map((f) => <CM.Item key={f} onSelect={() => copyAs(f)}>{f}</CM.Item>)}
          </CM.Sub>
          <CM.Item shortcut="⌥⌘C" disabled={!aggItems.find((a) => a.key === aggregator)?.raw} onSelect={() => copyAgg()}>Copy {aggItems.find((a) => a.key === aggregator)?.label} of Selection</CM.Item>
          <CM.Item shortcut="⇧⏎" onSelect={() => sel && setValueEditor({ r: sel.r1, c: sel.c1 })} disabled={!sel}>Open Value Editor</CM.Item>
          {p.onEdit && (
            <>
              <CM.Item shortcut="⏎" onSelect={() => sel && startEdit(sel.r1, sel.c1)} disabled={!sel}>Edit</CM.Item>
              <CM.Item onSelect={() => sel && p.onEdit!(at(sel.r1), sel.c1, null)} disabled={!sel || columns[sel.c1]?.nullable === false}>Set NULL</CM.Item>
            </>
          )}
          {sel && p.menu?.(at(sel.r1), sel.c1, { rows: selRows.map(at), cols: selCols })}
        </CM.Content>
      </CM.Root>
      {!findOpen && <IconButton title="Find on Current Page (⌥⌘F)" className="absolute top-1 right-3 z-20 bg-panel/80" onClick={() => openFind()}><Search /></IconButton>}
      </div>
      {range && (
        <div className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-t border-line bg-panel px-2 text-[12px]">
          <span className="shrink-0 text-muted">Aggregations</span>
          {aggItems.map((a) => (
            <button
              key={a.key}
              title={`Copy ${a.label} of selection and use it as the ⌥⌘C default`}
              onClick={() => { setAggregator(a.key); if (a.raw) copyText(a.raw, `${a.label} of selection`); }}
              className={cn("flex h-5 shrink-0 items-center gap-1 rounded px-1.5 hover:bg-hover", aggregator === a.key && "bg-selected")}
            >
              <span className="text-muted">{a.label}</span><span className="font-mono">{a.text}</span>
            </button>
          ))}
          <span className="ml-auto shrink-0 text-muted">⌥⌘C copies {aggItems.find((a) => a.key === aggregator)?.label}</span>
        </div>
      )}
      {valueEditor && (
        <ValueEditor
          column={columns[valueEditor.c]}
          value={getCell(at(valueEditor.r), valueEditor.c)}
          loadFull={p.loadFull ? () => p.loadFull!(at(valueEditor.r), valueEditor.c) : undefined}
          onClose={() => setValueEditor(null)}
          onSave={p.onEdit && p.rowStatus?.(at(valueEditor.r)) !== "deleted" ? (v) => { p.onEdit!(at(valueEditor.r), valueEditor.c, v); setValueEditor(null); } : undefined}
        />
      )}
    </div>
  );
}

function imageType(b: Uint8Array) {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return "image/webp";
  return "";
}

function ValueEditor({ column, value: initial, onClose, onSave, loadFull }: { column: Column; value: Cell; onClose: () => void; onSave?: (v: Cell) => void; loadFull?: () => Promise<Cell> }) {
  const [value, setValue] = useState<Cell>(initial);
  const [loading, setLoading] = useState(false);
  const truncated = isObj(value) && (value as { $trunc?: boolean }).$trunc === true;
  const bin = isObj(value) && "$bin" in value ? b64bytes((value as BinCell).$bin) : null;
  const [text, setText] = useState(value === null ? "" : cellFull(value));
  const [isNull, setNull] = useState(value === null);
  const [isDefault, setDefault] = useState(false);
  const parsed = useMemo(() => { try { const j = JSON.parse(text); return typeof j === "object" && j ? j : null; } catch { return null; } }, [text]);
  const img = bin ? imageType(bin) : "";
  const [mode, setMode] = useState<"Text" | "JSON" | "Hex" | "Image">(img ? "Image" : bin ? "Hex" : parsed ? "JSON" : "Text");
  const bytes = bin ?? new TextEncoder().encode(text);
  const hex = useMemo(() => {
    const lines: string[] = [];
    for (let i = 0; i < Math.min(bytes.length, 64 << 10); i += 16) {
      const chunk = Array.from(bytes.slice(i, i + 16));
      lines.push(i.toString(16).padStart(8, "0") + "  " + chunk.map((x) => x.toString(16).padStart(2, "0")).join(" ").padEnd(48) + "  " + chunk.map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : ".")).join(""));
    }
    return lines.join("\n");
  }, [bytes]);
  const imgUrl = useMemo(() => (img && bin ? URL.createObjectURL(new Blob([bin as BlobPart], { type: img })) : ""), [img, bin]);
  const full = async () => {
    if (!loadFull) return;
    setLoading(true);
    try {
      const v = await loadFull();
      setValue(v);
      setText(v === null ? "" : cellFull(v));
    } catch (e) {
      setStatus(String((e as Error).message));
    }
    setLoading(false);
  };
  const editable = !!onSave && !bin && !truncated;
  return (
    <Modal
      open
      onClose={onClose}
      width={720}
      title={<span>Value Editor · <span className="font-mono">{column.name}</span> <span className="text-muted">{column.type}</span></span>}
      footer={
        <>
          {onSave && <Button onClick={() => { setNull(true); setDefault(false); }} disabled={column.nullable === false}>Set NULL</Button>}
          {onSave && <Button onClick={() => { setDefault(true); setNull(false); }}>Set DEFAULT</Button>}
          {truncated && loadFull && <Button onClick={full} disabled={loading}>{loading ? "Loading…" : "Load Full Value"}</Button>}
          <div className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          {onSave && <Button variant="primary" disabled={!editable && !isNull && !isDefault} onClick={() => onSave(isDefault ? { $default: true } : isNull ? null : typeof initial === "number" && text.trim() !== "" && !isNaN(Number(text)) ? Number(text) : text)}>Apply</Button>}
        </>
      }
    >
      <div className="mb-2 flex items-center gap-1">
        {(["Text", "JSON", "Hex", ...(img ? ["Image" as const] : [])] as const).map((m) => (
          <Button key={m} variant={mode === m ? "primary" : "ghost"} className="h-6 px-2" onClick={() => setMode(m)}>{m}</Button>
        ))}
        <span className="ml-auto text-[12px] text-muted">
          {isNull ? "NULL" : isDefault ? "DEFAULT" : bin ? `binary · ${human((value as BinCell).size)}` : `${text.length.toLocaleString()} chars`}
          {truncated ? " · truncated preview" : ""}
        </span>
      </div>
      {mode === "Text" && <textarea readOnly={!editable} value={text} onChange={(e) => { setText(e.target.value); setNull(false); setDefault(false); }} className="h-80 w-full resize-none rounded-md border border-line bg-editor p-2 font-mono text-[12.5px] outline-none focus:border-accent" />}
      {mode === "JSON" && (parsed ? <div className="h-80 overflow-auto rounded-md border border-line bg-editor p-2"><JsonTree value={parsed} /></div> : <div className="text-muted">Not valid JSON.</div>)}
      {mode === "Hex" && <pre className="h-80 overflow-auto rounded-md border border-line bg-editor p-2 font-mono text-[12px]">{hex}</pre>}
      {mode === "Image" && <div className="flex h-80 items-center justify-center overflow-auto rounded-md border border-line bg-editor"><img src={imgUrl} className="max-h-full max-w-full" /></div>}
    </Modal>
  );
}

export function JsonTree({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }) {
  const [open, setOpen] = useState(depth < 2);
  const ext = isObj(value) ? extText(value) : undefined;
  const isNode = value !== null && typeof value === "object" && ext === undefined;
  const label = name !== undefined && <span className="text-[#9876aa] dark:text-[#c77dbb]">{name}: </span>;
  if (!isNode) {
    const s = ext ?? (typeof value === "string" ? JSON.stringify(value) : String(value));
    return (
      <div className="pl-4 font-mono text-[12.5px] leading-5">
        {label}
        <span className={ext ? "text-[#c77dbb]" : typeof value === "string" ? "text-[#067d17] dark:text-[#6aab73]" : typeof value === "number" ? "text-[#1750eb] dark:text-[#2aacb8]" : "text-kw"}>{s}</span>
      </div>
    );
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as object);
  return (
    <div className="font-mono text-[12.5px] leading-5">
      <div className="cursor-default select-none hover:bg-hover" onClick={() => setOpen(!open)}>
        <span className="inline-block w-4 text-center text-muted">{open ? "▾" : "▸"}</span>
        {label}
        <span className="text-muted">{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length} fields}`}</span>
      </div>
      {open && <div className="ml-2 border-l border-line pl-1">{entries.map(([k, v]) => <JsonTree key={k} name={k} value={v} depth={depth + 1} />)}</div>}
    </div>
  );
}