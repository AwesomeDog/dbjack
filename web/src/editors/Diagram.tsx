import { Columns3, Download, Maximize2, Minus, Plus, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import type { DataSource, NodeKind, TableInfo, TreeNode } from "../lib";
import { api, cn, dbSchemas } from "../lib";
import { openTab, setStatus, type DiagramTab } from "../store";
import { IconButton, Input, Sep } from "../components/ui";

const W = 208, HEAD = 26, ROW = 19, GAPX = 96, GAPY = 46, PAD = 40;

interface DiagramTable {
  name: string;
  kind: NodeKind;
  info: TableInfo;
}
interface Edge {
  key: string;
  from: string;
  to: string;
  fromCols: string[];
  toCols: string[];
  name: string;
  onDelete?: string;
}
interface Diagram {
  ns: string[];
  tables: DiagramTable[];
  edges: Edge[];
}
interface Box { name: string; x: number; y: number; w: number; h: number }

/** One namespace at a time; meta/children lists the objects and meta/table supplies columns and FKs. */
async function loadDiagram(d: DataSource, ns: string[]): Promise<Diagram> {
  let full = ns;
  if (dbSchemas(d.engine) && ns.length < 2) {
    const schemas = await api<TreeNode[]>("meta/children", { ds: d.id, kind: "database", ns });
    full = (schemas.find((s) => s.name === (d.engine === "sqlserver" ? "dbo" : "public")) ?? schemas[0])?.ns ?? ns;
  }
  const kind = d.engine === "mysql" || d.engine === "elasticsearch" ? "database" : "schema";
  const folders = await api<TreeNode[]>("meta/children", { ds: d.id, kind, ns: full });
  const nodes = folders.filter((f) => f.kind === "folder").flatMap((f) => f.children ?? [])
    .filter((n) => ["table", "view", "matview"].includes(n.kind) && n.object);
  const infos: (TableInfo | null)[] = nodes.map(() => null);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, nodes.length)) }, async () => {
    while (next < nodes.length) {
      const i = next++;
      try { infos[i] = await api<TableInfo>("meta/table", { ds: d.id, ns: full, object: nodes[i].object }); } catch { /* skip objects that cannot be introspected */ }
      done++;
      setStatus(`Loading diagram · ${done}/${nodes.length}`, { progress: done / nodes.length });
    }
  }));
  const tables: DiagramTable[] = nodes.map((n, i) => ({ name: n.object!, kind: n.kind, info: infos[i]! })).filter((t) => t.info);
  const known = new Set(tables.map((t) => t.name));
  const schema = full[full.length - 1];
  const edges: Edge[] = [];
  for (const t of tables) for (const fk of t.info.fks) {
    if (!known.has(fk.refTable)) continue;
    if (fk.refSchema && ![schema, full[0]].includes(fk.refSchema)) continue;
    edges.push({ key: `${t.name}\u0001${fk.name}`, from: t.name, to: fk.refTable, fromCols: fk.columns, toCols: fk.refColumns, name: fk.name, onDelete: fk.onDelete });
  }
  setStatus(`Diagram · ${tables.length} tables · ${edges.length} relations`);
  return { ns: full, tables, edges };
}

/** Layered left-to-right layout: tables referenced by others sit to the left of their referrers. */
function layout(d: Diagram, showColumns: boolean): Map<string, Box> {
  const byName = new Map(d.tables.map((t) => [t.name, t]));
  const height = (t: DiagramTable) => HEAD + (showColumns ? Math.max(1, t.info.columns.length) * ROW : 0);
  const layer = new Map(d.tables.map((t) => [t.name, 0]));
  for (let pass = 0; pass < d.tables.length; pass++) {
    let changed = false;
    for (const e of d.edges) {
      if (e.from === e.to) continue;
      const want = (layer.get(e.to) ?? 0) + 1;
      if (want > (layer.get(e.from) ?? 0)) { layer.set(e.from, want); changed = true; }
    }
    if (!changed) break;
  }
  const cols = new Map<number, string[]>();
  for (const t of d.tables) {
    const l = layer.get(t.name)!;
    cols.set(l, [...(cols.get(l) ?? []), t.name]);
  }
  const heights = new Map<number, number>();
  for (const [l, names] of cols) heights.set(l, names.reduce((s, n) => s + height(byName.get(n)!) + GAPY, -GAPY));
  const maxH = Math.max(1, ...heights.values());
  const boxes = new Map<string, Box>();
  for (const [l, names] of cols) {
    let y = PAD + (maxH - heights.get(l)!) / 2;
    for (const n of [...names].sort()) {
      boxes.set(n, { name: n, x: PAD + l * (W + GAPX), y, w: W, h: height(byName.get(n)!) });
      y += height(byName.get(n)!) + GAPY;
    }
  }
  return boxes;
}

export function DiagramView({ tab, d }: { tab: DiagramTab; d: DataSource }) {
  const [diagram, setDiagram] = useState<Diagram | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [showColumns, setShowColumns] = useState(true);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [moved, setMoved] = useState<Record<string, { x: number; y: number }>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [find, setFind] = useState("");
  const svgRef = useRef<SVGSVGElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ mode: "pan" | "node"; name?: string; sx: number; sy: number; ox: number; oy: number; shifted: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    loadDiagram(d, tab.ns).then((r) => {
      if (!alive) return;
      setDiagram(r);
      setMoved({});
      setSelected(tab.focus ?? null);
    }, (e) => { if (alive) { setError(String((e as Error).message)); setStatus("Diagram failed"); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [d.id, tab.ns.join("/"), reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const byName = useMemo(() => new Map((diagram?.tables ?? []).map((t) => [t.name, t])), [diagram]);
  const boxes = useMemo(() => {
    const b = diagram ? layout(diagram, showColumns) : new Map<string, Box>();
    for (const [n, p] of Object.entries(moved)) {
      const old = b.get(n);
      if (old) b.set(n, { ...old, x: p.x, y: p.y });
    }
    return b;
  }, [diagram, showColumns, moved]);
  const bounds = useMemo(() => {
    const all = [...boxes.values()];
    if (!all.length) return { x: 0, y: 0, w: 1, h: 1 };
    const x = Math.min(...all.map((b) => b.x)), y = Math.min(...all.map((b) => b.y));
    return { x, y, w: Math.max(...all.map((b) => b.x + b.w)) - x, h: Math.max(...all.map((b) => b.y + b.h)) - y };
  }, [boxes]);

  const fit = useCallback(() => {
    const el = wrapRef.current;
    if (!el || !boxes.size) return;
    const k = Math.min(1.2, Math.min(el.clientWidth / (bounds.w + PAD * 2), el.clientHeight / (bounds.h + PAD * 2)));
    setView({ k, x: (el.clientWidth - bounds.w * k) / 2 - bounds.x * k, y: (el.clientHeight - bounds.h * k) / 2 - bounds.y * k });
  }, [boxes, bounds]);

  const focus = useCallback((name: string) => {
    const b = boxes.get(name);
    const el = wrapRef.current;
    if (!b || !el) return;
    setSelected(name);
    setView((v) => ({ ...v, x: el.clientWidth / 2 - (b.x + b.w / 2) * v.k, y: el.clientHeight / 2 - (b.y + b.h / 2) * v.k }));
  }, [boxes]);

  useEffect(() => {
    if (diagram && boxes.size) fit();
  }, [diagram]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (diagram && tab.focus && boxes.has(tab.focus)) focus(tab.focus);
  }, [tab.focus, diagram]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      setView((v) => {
        const k = Math.max(0.15, Math.min(3, v.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
        return { k, x: mx - (mx - v.x) * k / v.k, y: my - (my - v.y) * k / v.k };
      });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  const down = (e: RPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    svgRef.current?.setPointerCapture(e.pointerId);
    drag.current = { mode: "pan", sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y, shifted: false };
  };
  const nodeDown = (e: RPointerEvent<SVGGElement>, name: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const b = boxes.get(name)!;
    svgRef.current?.setPointerCapture(e.pointerId);
    drag.current = { mode: "node", name, sx: e.clientX, sy: e.clientY, ox: b.x, oy: b.y, shifted: false };
  };
  const move = (e: RPointerEvent<SVGSVGElement>) => {
    const g = drag.current;
    if (!g) return;
    const dx = (e.clientX - g.sx) / view.k, dy = (e.clientY - g.sy) / view.k;
    if (Math.abs(e.clientX - g.sx) + Math.abs(e.clientY - g.sy) > 3) g.shifted = true;
    if (g.mode === "pan") setView((v) => ({ ...v, x: g.ox + e.clientX - g.sx, y: g.oy + e.clientY - g.sy }));
    else if (g.name) setMoved((m) => ({ ...m, [g.name!]: { x: g.ox + dx, y: g.oy + dy } }));
  };
  const up = (e: RPointerEvent<SVGSVGElement>) => {
    const g = drag.current;
    drag.current = null;
    if (!g) return;
    svgRef.current?.releasePointerCapture(e.pointerId);
    if (g.mode === "node" && !g.shifted) setSelected(g.name ?? null);
    if (g.mode === "pan" && !g.shifted) setSelected(null);
  };

  const zoom = (f: number) => setView((v) => {
    const el = wrapRef.current;
    const mx = (el?.clientWidth ?? 0) / 2, my = (el?.clientHeight ?? 0) / 2;
    const k = Math.max(0.15, Math.min(3, v.k * f));
    return { k, x: mx - (mx - v.x) * k / v.k, y: my - (my - v.y) * k / v.k };
  });

  const exportPNG = async () => {
    const svg = svgRef.current;
    if (!svg || !boxes.size) return;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const w = Math.ceil(bounds.w + PAD * 2), h = Math.ceil(bounds.h + PAD * 2);
    const x = bounds.x - PAD, y = bounds.y - PAD;
    clone.setAttribute("width", String(w));
    clone.setAttribute("height", String(h));
    clone.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
    clone.querySelector("#diagram-view")?.removeAttribute("transform");
    const style = getComputedStyle(document.documentElement);
    let text = new XMLSerializer().serializeToString(clone);
    for (const v of ["--panel", "--editor", "--fg", "--muted", "--border", "--accent", "--hover", "--selected"]) {
      text = text.split(`var(${v})`).join(style.getPropertyValue(v).trim() || "#888888");
    }
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(text);
    try {
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = w * 2;
      canvas.height = h * 2;
      const ctx = canvas.getContext("2d")!;
      ctx.scale(2, 2);
      ctx.fillStyle = style.getPropertyValue("--editor").trim() || "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const a = document.createElement("a");
      a.href = canvas.toDataURL("image/png");
      a.download = `dbjack-diagram-${(diagram?.ns ?? tab.ns).join("-")}.png`;
      a.click();
      setStatus("Diagram exported to image");
    } catch { setStatus("Failed to export diagram"); }
  };

  const doFind = () => {
    const q = find.trim().toLowerCase();
    if (!q) return;
    const hit = [...boxes.keys()].find((n) => n.toLowerCase() === q) ?? [...boxes.keys()].find((n) => n.toLowerCase().includes(q));
    if (hit) focus(hit);
    else setStatus(`No table matching ${find}`);
  };

  const active = hover ?? selected;
  const edges = diagram?.edges ?? [];
  const colY = (name: string, col?: string) => {
    const b = boxes.get(name)!;
    if (!showColumns || !col) return b.y + HEAD / 2;
    const i = byName.get(name)?.info.columns.findIndex((c) => c.name === col) ?? -1;
    return i < 0 ? b.y + HEAD / 2 : b.y + HEAD + i * ROW + ROW / 2;
  };
  const fkCols = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const e of edges) {
      const s = m.get(e.from) ?? new Set<string>();
      e.fromCols.forEach((c) => s.add(c));
      m.set(e.from, s);
    }
    return m;
  }, [diagram]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex h-full flex-col bg-editor">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-line bg-panel px-2">
        <span className="mr-2 max-w-52 truncate font-semibold">Diagram · {(diagram?.ns ?? tab.ns).join(".")}</span>
        <IconButton title="Refresh" onClick={() => setReloadKey((k) => k + 1)}><RefreshCw className={cn(loading && "animate-spin")} /></IconButton>
        <Sep />
        <IconButton title="Zoom In" onClick={() => zoom(1.2)}><Plus /></IconButton>
        <IconButton title="Zoom Out" onClick={() => zoom(1 / 1.2)}><Minus /></IconButton>
        <IconButton title="Fit to Window" onClick={fit}><Maximize2 /></IconButton>
        <Sep />
        <IconButton title="Show / Hide Columns" active={showColumns} onClick={() => setShowColumns((v) => !v)}><Columns3 /></IconButton>
        <IconButton title="Export to Image" onClick={exportPNG}><Download /></IconButton>
        <div className="flex-1" />
        <div className="flex w-44 items-center gap-1">
          <Search className="size-3.5 shrink-0 text-muted" />
          <Input value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") doFind(); }} placeholder="Find table" className="h-6" />
        </div>
        <span className="ml-2 shrink-0 text-[11px] text-muted">{diagram ? `${diagram.tables.length} tables · ${edges.length} relation${edges.length === 1 ? "" : "s"}` : loading ? "loading…" : ""}</span>
      </div>
      <div ref={wrapRef} className="relative min-h-0 flex-1 overflow-hidden">
        {(error || (diagram && !diagram.tables.length)) && (
          <div className="absolute inset-0 z-10 flex items-center justify-center p-6 text-center text-muted">
            {error || "No tables or views in this namespace"}
          </div>
        )}
        <svg
          ref={svgRef} className="h-full w-full" onPointerDown={down} onPointerMove={move} onPointerUp={up}
          style={{ cursor: drag.current?.mode === "pan" ? "grabbing" : "grab", touchAction: "none" }}
        >
          <defs>
            <marker id="dg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M1 1L9 5L1 9" fill="none" stroke="var(--muted)" strokeWidth="1.5" />
            </marker>
            <marker id="dg-arrow-active" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M1 1L9 5L1 9" fill="none" stroke="var(--accent)" strokeWidth="1.6" />
            </marker>
          </defs>
          <g id="diagram-view" transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {edges.map((e) => {
              const fb = boxes.get(e.from), tb = boxes.get(e.to);
              if (!fb || !tb) return null;
              const y1 = colY(e.from, e.fromCols[0]), y2 = colY(e.to, e.toCols[0]);
              const right = e.from === e.to || tb.x >= fb.x + fb.w;
              const x1 = right ? fb.x + fb.w : fb.x;
              const x2 = right ? tb.x : tb.x + tb.w;
              const dx = e.from === e.to ? 55 : Math.max(30, Math.abs(x2 - x1) / 2);
              const path = e.from === e.to
                ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x1 + dx} ${y2}, ${x1} ${y2}`
                : `M ${x1} ${y1} C ${x1 + (right ? dx : -dx)} ${y1}, ${x2 - (right ? dx : -dx)} ${y2}, ${x2} ${y2}`;
              const on = !!active && (e.from === active || e.to === active);
              const dim = !!active && !on;
              return (
                <g key={e.key} opacity={dim ? 0.18 : 1}>
                  <title>{`${e.name}: ${e.from}(${e.fromCols.join(", ")}) → ${e.to}(${e.toCols.join(", ")})${e.onDelete ? ` · ON DELETE ${e.onDelete}` : ""}`}</title>
                  <path d={path} fill="none" stroke={on ? "var(--accent)" : "var(--muted)"} strokeWidth={on ? 2 : 1.2} markerEnd={`url(#${on ? "dg-arrow-active" : "dg-arrow"})`} />
                  {on && <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 5} textAnchor="middle" fontSize="10" fill="var(--accent)">{e.name}</text>}
                </g>
              );
            })}
            {diagram?.tables.map((t) => {
              const b = boxes.get(t.name)!;
              const on = active === t.name || (!!active && edges.some((e) => (e.from === active && e.to === t.name) || (e.to === active && e.from === t.name)));
              const dim = !!active && !on && active !== t.name;
              const keys = fkCols.get(t.name) ?? new Set<string>();
              return (
                <g
                  key={t.name} opacity={dim ? 0.45 : 1}
                  onPointerDown={(e) => nodeDown(e, t.name)}
                  onPointerEnter={() => setHover(t.name)} onPointerLeave={() => setHover(null)}
                  onDoubleClick={() => openTab({ kind: "data", ds: tab.ds, ns: diagram.ns, object: t.name, objectKind: t.kind })}
                  style={{ cursor: "move" }}
                >
                  <title>{`${t.name} · double-click to open data`}</title>
                  <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="5" fill="var(--panel)" stroke={selected === t.name || hover === t.name ? "var(--accent)" : "var(--border)"} strokeWidth={selected === t.name ? 1.6 : 1} />
                  <rect x={b.x} y={b.y} width={b.w} height={HEAD} rx="5" fill="var(--hover)" />
                  <rect x={b.x} y={b.y + HEAD - 5} width={b.w} height="5" fill="var(--hover)" />
                  <text x={b.x + 10} y={b.y + 17} fontSize="12" fontWeight="500" fill="var(--fg)">{t.name.length > 26 ? t.name.slice(0, 25) + "…" : t.name}</text>
                  {t.kind !== "table" && <text x={b.x + b.w - 8} y={b.y + 17} textAnchor="end" fontSize="9" fill="var(--muted)">{t.kind === "matview" ? "MV" : "VIEW"}</text>}
                  {showColumns && t.info.columns.map((c, i) => {
                    const y = b.y + HEAD + i * ROW;
                    return (
                      <g key={c.name}>
                        {i % 2 === 1 && <rect x={b.x + 1} y={y} width={b.w - 2} height={ROW} fill="var(--editor)" opacity="0.55" />}
                        {c.pk && <circle cx={b.x + 12} cy={y + ROW / 2} r="3" fill="#e6b450" />}
                        {!c.pk && keys.has(c.name) && <circle cx={b.x + 12} cy={y + ROW / 2} r="3" fill="var(--accent)" />}
                        <text x={b.x + 22} y={y + 13} fontSize="11" fill="var(--fg)" fontWeight={c.pk ? "500" : "400"}>{c.name.length > 15 ? c.name.slice(0, 14) + "…" : c.name}</text>
                        <text x={b.x + b.w - 8} y={y + 13} textAnchor="end" fontSize="10" fill="var(--muted)">{(c.type || "").length > 10 ? c.type.slice(0, 9) + "…" : c.type}</text>
                      </g>
                    );
                  })}
                </g>
              );
            })}
          </g>
        </svg>
        <div className="pointer-events-none absolute bottom-2 left-3 text-[11px] text-muted">Drag to pan · Scroll to zoom · Drag a table to move it · Double-click to open data</div>
      </div>
    </div>
  );
}
