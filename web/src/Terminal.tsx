import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { cn } from "./lib";
import type { TerminalTab } from "./store";
import { openDialog, useStore } from "./store";
import { DM, IconButton } from "./components/ui";

// Terminal tool window: one shell on the dbjack host per tab (server: internal/server/terminal.go).

const set = useStore.setState;
const get = useStore.getState;

/** The bottom tool window panel in App; expanded when a tool window is shown. */
export const bottomPanel: { current: PanelImperativeHandle | null } = { current: null };
const terms = new Map<string, XTerm>();

const THEMES: Record<"light" | "darcula", ITheme> = {
  darcula: { background: "#1e1f22", foreground: "#bcbec4", cursor: "#cecece", selectionBackground: "#214283" },
  light: {
    background: "#ffffff", foreground: "#080808", cursor: "#000000", selectionBackground: "#a6d2ff",
    black: "#000000", red: "#cd3131", green: "#00bc00", yellow: "#949800", blue: "#0451a5", magenta: "#bc05bc", cyan: "#0598bc", white: "#555555",
    brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#14ce14", brightYellow: "#b5ba00", brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0598bc", brightWhite: "#a5a5a5",
  },
};

function reveal() {
  set({ bottom: "terminal" });
  if (bottomPanel.current?.isCollapsed()) bottomPanel.current.expand();
  requestAnimationFrame(() => terms.get(get().activeTerminal ?? "")?.focus());
}

/** New tab: "Local" runs the Settings shell (or the server default); a shell picked from the list is named after it. */
export function newTerminal(pick?: string) {
  const s = get();
  if (!s.shells.length) return reveal();
  const shell = pick ?? (s.shells.some((x) => x.path === s.settings.shell) ? s.settings.shell! : s.defaultShell);
  const base = pick ? (s.shells.find((x) => x.path === pick)?.name ?? pick) : "Local";
  const titles = new Set(s.terminals.map((t) => t.title));
  let title = base;
  for (let n = 2; titles.has(title); n++) title = `${base} (${n})`;
  const id = `term${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  set({ terminals: [...s.terminals, { id, title, shell }], activeTerminal: id });
  reveal();
}

/** Shows Terminal, opening a "Local" tab when there is none. */
export function showTerminal() {
  if (get().terminals.length) reveal();
  else newTerminal();
}

/** Alt+F12: shows and focuses Terminal; hides it when it already has focus. */
export function toggleTerminal() {
  if (get().bottom === "terminal" && document.activeElement?.closest(".xterm") && !bottomPanel.current?.isCollapsed()) {
    bottomPanel.current?.collapse();
    (document.activeElement as HTMLElement).blur();
  } else showTerminal();
}

export function closeTerminal(id: string) {
  const s = get();
  const i = s.terminals.findIndex((t) => t.id === id);
  const terminals = s.terminals.filter((t) => t.id !== id);
  const activeTerminal = s.activeTerminal === id ? terminals[Math.min(i, terminals.length - 1)]?.id : s.activeTerminal;
  set({ terminals, activeTerminal, ...(terminals.length ? {} : { bottom: "services" as const }) });
}

/** Tool window names in the bottom panel header; switches between Services and Terminal. */
export function ToolWindowTitles({ current }: { current: "services" | "terminal" }) {
  const item = (w: "services" | "terminal", label: string) => (
    <button onClick={() => (w === "terminal" ? showTerminal() : set({ bottom: "services" }))} className={cn("mr-2 shrink-0", w === current ? "font-semibold" : "text-muted hover:text-fg")}>
      {label}
    </button>
  );
  return <>{item("services", "Services")}{item("terminal", "Terminal")}</>;
}

export function TerminalWindow() {
  const terminals = useStore((s) => s.terminals);
  const active = useStore((s) => s.activeTerminal);
  const shown = useStore((s) => s.bottom === "terminal");
  const shells = useStore((s) => s.shells);
  // Shells start when their tab is first shown, not when the workspace is restored.
  const [started, setStarted] = useState<string[]>([]);
  useEffect(() => { if (shown && active && !started.includes(active)) setStarted([...started, active]); }, [shown, active, started]);

  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-2">
        <ToolWindowTitles current="terminal" />
        {terminals.map((t) => <TermTab key={t.id} t={t} active={t.id === active} />)}
        <IconButton title="New Tab" disabled={!shells.length} onClick={() => newTerminal()}><Plus /></IconButton>
        <DM.Root>
          <DM.Trigger asChild><IconButton title="New Tab with Shell" disabled={!shells.length} className="w-4 [&_svg]:size-3.5"><ChevronDown /></IconButton></DM.Trigger>
          <DM.Content onCloseAutoFocus={(e) => e.preventDefault()}>
            {shells.map((s) => (
              <DM.Item key={s.path} onSelect={() => newTerminal(s.path)}>
                {s.name}
                <span className="ml-auto pl-6 font-mono text-[11px] opacity-60">{s.path}</span>
              </DM.Item>
            ))}
            <DM.Sep />
            <DM.Item onSelect={() => openDialog({ kind: "settings" })}>Terminal Settings…</DM.Item>
          </DM.Content>
        </DM.Root>
      </div>
      <div className="relative min-h-0 flex-1 bg-editor">
        {!shells.length && <div className="p-3 text-muted">No shell found on the dbjack host (e.g. the distroless Docker image).</div>}
        {terminals.filter((t) => started.includes(t.id)).map((t) => <TermView key={t.id} tab={t} visible={shown && t.id === active} />)}
      </div>
    </div>
  );
}

function TermTab({ t, active }: { t: TerminalTab; active: boolean }) {
  const [edit, setEdit] = useState<string | null>(null);
  const cancel = useRef(false);
  const done = () => {
    const title = edit?.trim();
    if (!cancel.current && title) set((s) => ({ terminals: s.terminals.map((x) => (x.id === t.id ? { ...x, title } : x)) }));
    cancel.current = false;
    setEdit(null);
  };
  return (
    <div
      onClick={() => set({ activeTerminal: t.id })}
      onDoubleClick={() => setEdit(t.title)}
      onAuxClick={(e) => e.button === 1 && closeTerminal(t.id)}
      title="Double-click to rename"
      className={cn("flex h-6 shrink-0 cursor-default items-center gap-1.5 rounded-md px-2", active ? "bg-selected" : "hover:bg-hover")}
    >
      {edit === null ? (
        <span className="max-w-44 truncate">{t.title}</span>
      ) : (
        <input
          autoFocus
          value={edit}
          onChange={(e) => setEdit(e.target.value)}
          onBlur={done}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") cancel.current = true;
            if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
          }}
          className="h-5 w-28 rounded bg-editor px-1 outline-none ring-1 ring-accent"
        />
      )}
      <X className="size-3 opacity-50 hover:opacity-100" onClick={(e) => { e.stopPropagation(); closeTerminal(t.id); }} />
    </div>
  );
}

function TermView({ tab, visible }: { tab: TerminalTab; visible: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const theme = useStore((s) => s.settings.theme);

  useEffect(() => {
    const box = el.current!;
    const term = new XTerm({ fontFamily: '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace', fontSize: 13, lineHeight: 1.2, cursorBlink: true, scrollback: 5000, theme: THEMES[get().settings.theme] });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(box);
    const refit = () => box.clientWidth && fit.fit();
    refit();

    // A restored tab whose shell is gone falls back to the default shell.
    const shell = get().shells.some((s) => s.path === tab.shell) ? tab.shell : "";
    const url = new URL(`api/terminal?${new URLSearchParams({ shell, cols: String(term.cols), rows: String(term.rows) })}`, document.baseURI);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const send = (d: string | Uint8Array<ArrayBuffer>) => ws.readyState === WebSocket.OPEN && ws.send(d);
    const enc = new TextEncoder();
    ws.onmessage = (e) => term.write(new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = (e) => {
      // As in DataGrip, a tab closes when its shell exits.
      if (e.code === 1000 && e.reason.startsWith("exit")) closeTerminal(tab.id);
      else term.write(`\r\n\x1b[31m${e.reason || "Connection to the dbjack host closed"}\x1b[0m\r\n`);
    };
    const subs = [
      term.onData((d) => send(enc.encode(d))),
      term.onBinary((d) => send(Uint8Array.from(d, (c) => c.charCodeAt(0)))),
      term.onResize(({ cols, rows }) => send(JSON.stringify({ cols, rows }))),
    ];
    const ro = new ResizeObserver(refit);
    ro.observe(box);
    terms.set(tab.id, term);
    return () => {
      terms.delete(tab.id);
      ro.disconnect();
      subs.forEach((s) => s.dispose());
      ws.onclose = null;
      ws.close();
      term.dispose();
    };
  }, [tab.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { const t = terms.get(tab.id); if (t) t.options.theme = THEMES[theme]; }, [theme, tab.id]);
  useEffect(() => { if (visible) terms.get(tab.id)?.focus(); }, [visible, tab.id]);

  return (
    <div className={cn("absolute inset-0 py-1 pl-2", !visible && "invisible")}>
      <div ref={el} className="h-full w-full" />
    </div>
  );
}
