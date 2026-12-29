import { Search, Settings, Settings2, X } from "lucide-react";
import { useEffect } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Dialogs } from "./dialogs/Dialogs";
import { EditorArea } from "./editors/Editors";
import { EngineBadge, Explorer } from "./Explorer";
import { cn, colorSolid, dsLabel, isSql, readOnly } from "./lib";
import { Services } from "./Services";
import { bottomPanel, TerminalWindow, toggleTerminal } from "./Terminal";
import { init, openDialog, useStore } from "./store";
import { IconButton, Kbd } from "./components/ui";

export function App() {
  const theme = useStore((s) => s.settings.theme);
  const terminal = useStore((s) => s.bottom === "terminal");
  useEffect(() => { document.documentElement.classList.toggle("dark", theme === "darcula"); }, [theme]);
  useEffect(() => { init(); }, []);

  // Search Everywhere: double Shift. Terminal: Alt+F12.
  useEffect(() => {
    let last = 0;
    const down = (e: KeyboardEvent) => {
      if (e.key !== "Shift") last = 0;
      if (e.altKey && e.key === "F12") { e.preventDefault(); e.stopPropagation(); toggleTerminal(); }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key !== "Shift") return;
      const t = Date.now();
      if (t - last < 350) { useStore.setState({ searchOpen: true }); last = 0; } else last = t;
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => { window.removeEventListener("keydown", down, true); window.removeEventListener("keyup", up, true); };
  }, []);

  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <div className="min-h-0 flex-1">
        <Group orientation="horizontal">
          <Panel defaultSize={300} minSize={180} maxSize="50%">
            <Explorer />
          </Panel>
          <Separator className="w-px bg-line transition-colors hover:bg-accent data-[separator=active]:bg-accent" />
          <Panel minSize={300}>
            <Group orientation="vertical">
              <Panel minSize={120}>
                <EditorArea />
              </Panel>
              <Separator className="h-px bg-line transition-colors hover:bg-accent" />
              <Panel panelRef={bottomPanel} defaultSize={260} minSize={32} collapsible collapsedSize={32}>
                <div className={cn("h-full", terminal && "hidden")}><Services /></div>
                <div className={cn("h-full", !terminal && "hidden")}><TerminalWindow /></div>
              </Panel>
            </Group>
          </Panel>
        </Group>
      </div>
      <StatusBar />
      <Dialogs />
    </div>
  );
}

function TopBar() {
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-panel px-3">
      <span className="mr-3 font-bold tracking-tight"><span className="text-accent">db</span>jack</span>
      <div className="flex-1" />
      <button onClick={() => useStore.setState({ searchOpen: true })} className="flex h-6.5 w-72 items-center gap-2 rounded-md border border-line bg-editor px-2 text-muted hover:border-accent dark:border-[#4e5157]">
        <Search className="size-3.5" />
        <span className="flex-1 text-left">Search Everywhere</span>
        <Kbd>⇧⇧</Kbd>
      </button>
      <div className="flex-1" />
      <IconButton title="Data Sources" onClick={() => openDialog({ kind: "datasources" })}><Settings2 /></IconButton>
      <IconButton title="Settings" onClick={() => openDialog({ kind: "settings" })}><Settings /></IconButton>
    </div>
  );
}

function StatusBar() {
  const status = useStore((s) => s.status);
  const tasks = useStore((s) => s.tasks);
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeId));
  const d = useStore((s) => s.datasources.find((x) => x.id === tab?.ds));
  return (
    <div className="flex h-6 shrink-0 items-center gap-3 border-t border-line bg-panel px-3 text-[12px] text-muted">
      <span className="truncate">{status.text}</span>
      {status.progress !== undefined && (
        <div className="h-1.5 w-40 overflow-hidden rounded-full bg-hover">
          <div className="h-full bg-accent transition-all" style={{ width: `${Math.round(status.progress * 100)}%` }} />
        </div>
      )}
      {Object.entries(tasks).map(([id, t]) => (
        <button key={id} title={`Cancel ${t.label}`} onClick={t.onCancel} className="flex max-w-48 shrink-0 items-center gap-1 rounded border border-line px-1.5 hover:bg-hover">
          <span className="truncate">{t.label}</span><X className="size-3.5" />
        </button>
      ))}
      <div className="flex-1" />
      {d && tab && (
        <span className="flex items-center gap-1.5">
          {d.color && <span className="size-2 rounded-full" style={{ background: colorSolid[d.color] }} />}
          <EngineBadge engine={d.engine} className="scale-90" />
          {dsLabel(d)}{tab.ns.length > 0 && ` · ${tab.ns.join(".")}`}
          {tab.kind === "console" && isSql(d.engine) && !readOnly(d.engine) && <span>· Tx: {tab.tx === "auto" ? "Auto" : "Manual"}</span>}
        </span>
      )}
    </div>
  );
}