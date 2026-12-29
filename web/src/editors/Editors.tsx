import { FileCode, Network, Send, SquareTerminal, Table2, X } from "lucide-react";
import { ConsoleEditor } from "./Console";
import { DataEditor } from "./DataEditor";
import { DdlView } from "./DdlView";
import { DiagramView } from "./Diagram";
import { copyText } from "../components/Grid";
import { cn, colorSolid, dsLabel, tintStyle } from "../lib";
import { KafkaConsumer, KafkaGroup, KafkaProducer } from "./Kafka";
import { RedisKeyEditor } from "./RedisKeyEditor";
import type { Tab } from "../store";
import { closeTab, closeTabs, newConsole, tabTitle, tabUrl, useStore } from "../store";
import { Button, CM } from "../components/ui";

export function EditorArea() {
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeId);
  const datasources = useStore((s) => s.datasources);
  if (!tabs.length) return <EmptyState />;
  return (
    <div className="flex h-full flex-col bg-editor">
      <div className="flex h-9 shrink-0 items-end overflow-x-auto border-b border-line bg-panel">
        {tabs.map((t) => {
          const d = datasources.find((x) => x.id === t.ds);
          const Icon = t.kind === "console" ? SquareTerminal : t.kind === "data" ? Table2 : t.kind === "diagram" ? Network : t.kind === "producer" ? Send : FileCode;
          const active = t.id === activeId;
          return (
            <CM.Root key={t.id}>
              <CM.Trigger asChild>
                <div
                  onMouseDown={(e) => (e.button === 1 ? closeTab(t.id) : e.button === 0 && useStore.setState({ activeId: t.id }))}
                  title={[d ? dsLabel(d) : "?", t.ns.join("."), "object" in t ? t.object : ""].filter(Boolean).join(" · ")}
                  style={tintStyle(d)}
                  className={cn("group relative flex h-9 shrink-0 cursor-default items-center gap-1.5 border-r border-line px-3", active ? "bg-editor" : "hover:bg-hover")}
                >
                  {active && <div className="absolute inset-x-0 bottom-0 h-0.5 bg-accent" />}
                  {d?.color && <div className="absolute inset-x-0 top-0 h-0.5" style={{ background: colorSolid[d.color] }} />}
                  <Icon className={cn("size-4", t.kind === "console" ? "text-muted" : t.kind === "data" ? "text-[#548af7]" : t.kind === "diagram" ? "text-[#5fb865]" : "text-[#d9a343]")} />
                  <span className="max-w-48 truncate">{tabTitle(t)}</span>
                  <button onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(t.id)} className="rounded p-0.5 opacity-0 group-hover:opacity-70 hover:bg-hover hover:opacity-100">
                    <X className="size-3" />
                  </button>
                </div>
              </CM.Trigger>
              <CM.Content>
                <CM.Item onSelect={() => closeTab(t.id)}>Close</CM.Item>
                <CM.Item onSelect={() => closeTabs((x) => x.id === t.id)}>Close Other Tabs</CM.Item>
                <CM.Item onSelect={() => closeTabs(() => false)}>Close All Tabs</CM.Item>
                <CM.Sep />
                <CM.Item onSelect={() => copyText(location.origin + tabUrl(t), "link")}>Copy Link</CM.Item>
              </CM.Content>
            </CM.Root>
          );
        })}
      </div>
      <div className="relative min-h-0 flex-1">
        {tabs.map((t) => (
          <div key={t.id} className={cn("absolute inset-0", t.id !== activeId && "invisible")}>
            <TabBody tab={t} />
          </div>
        ))}
      </div>
    </div>
  );
}

function TabBody({ tab }: { tab: Tab }) {
  const d = useStore((s) => s.datasources.find((x) => x.id === tab.ds));
  if (!d) return null;
  if (tab.kind === "console") return <ConsoleEditor tab={tab} d={d} />;
  if (tab.kind === "ddl") return <DdlView tab={tab} d={d} />;
  if (tab.kind === "diagram") return <DiagramView tab={tab} d={d} />;
  if (tab.kind === "producer") return <KafkaProducer tab={tab} d={d} />;
  if (d.engine === "kafka") return tab.objectKind === "group" ? <KafkaGroup tab={tab} d={d} /> : <KafkaConsumer tab={tab} d={d} />;
  if (d.engine === "redis") return <RedisKeyEditor tab={tab} d={d} />;
  return <DataEditor tab={tab} d={d} />;
}

function EmptyState() {
  const first = useStore((s) => s.datasources.find((d) => d.engine !== "kafka"));
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-editor text-muted">
      <div className="text-[15px] font-medium text-fg">No open editors</div>
      <div className="flex flex-col gap-1.5 text-center">
        <div>Search Everywhere <span className="font-mono">Double ⇧</span></div>
        <div>Open an object with a double-click in Database Explorer</div>
      </div>
      {first && <Button className="mt-2" onClick={() => newConsole(first.id)}><SquareTerminal className="size-4" />New Query Console</Button>}
    </div>
  );
}