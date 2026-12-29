import { Command, defaultFilter } from "cmdk";
import { Search } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { EngineBadge } from "../Explorer";
import { copyText } from "../components/Grid";
import { api, cn, dsLabel, isSql, readOnly, templatesFor } from "../lib";
import { insertTemplate } from "../editors/Console";
import { closeTabs, dsById, newConsole, openDialog, openTab, tabUrl, useStore } from "../store";
import { Kbd } from "../components/ui";
import { showTerminal } from "../Terminal";

interface SearchItem {
  key: string;
  group: "Objects" | "Actions" | "Live Templates";
  label: string;
  detail?: string;
  icon?: ReactNode;
  run: () => void;
}

const DATA = ["table", "view", "matview", "collection", "topic", "group"];

export function SearchEverywhere() {
  const datasources = useStore((s) => s.datasources);
  const names = useStore((s) => s.names);
  const tree = useStore((s) => s.tree);
  const redisScan = useStore((s) => s.redisScan);
  const separator = useStore((s) => s.separator);
  const custom = useStore((s) => s.customTemplates);
  const settings = useStore((s) => s.settings);
  const active = useStore((s) => s.tabs.find((t) => t.id === s.activeId));
  const [q, setQ] = useState("");
  const close = () => useStore.setState({ searchOpen: false });
  const activeDs = active ? dsById(active.ds) : datasources[0];

  useEffect(() => {
    // First search of a data source fetches the names of all its namespaces once.
    for (const d of datasources) {
      if (names[d.id] || d.engine === "redis") continue;
      useStore.setState((s) => ({ names: { ...s.names, [d.id]: "loading" } }));
      api<{ kind: string; ns: string[]; name: string }[]>("meta/names", { ds: d.id }).then(
        (list) => useStore.setState((s) => ({ names: { ...s.names, [d.id]: list } })),
        () => useStore.setState((s) => { const n = { ...s.names }; delete n[d.id]; return { names: n }; }),
      );
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => {
    const out: SearchItem[] = [];
    for (const d of datasources) {
      if (d.engine === "redis") {
        const dbs = tree[[d.id, "datasource", ""].join("\u0001")];
        if (Array.isArray(dbs)) for (const db of dbs) out.push({ key: `${d.id}/db/${db.ns[0]}`, group: "Objects", label: db.name, detail: `database · ${dsLabel(d)}`, icon: <EngineBadge engine={d.engine} />, run: () => newConsole(d.id, db.ns) });
        for (const [k, scan] of Object.entries(redisScan)) {
          if (!k.startsWith(d.id + "/")) continue;
          const db = k.slice(d.id.length + 1);
          const prefixes = new Set<string>();
          for (const key of scan.keys) {
            const parts = key.key.split(separator);
            for (let i = 1; i < parts.length; i++) prefixes.add(parts.slice(0, i).join(separator) + separator);
          }
          for (const p of prefixes) out.push({ key: `${k}/${p}`, group: "Objects", label: p, detail: `prefix · ${dsLabel(d)} · db${db}`, icon: <EngineBadge engine={d.engine} />, run: () => newConsole(d.id, [db], `SCAN 0 MATCH ${p}* COUNT 1000\n`) });
        }
        continue;
      }
      const list = names[d.id];
      if (!Array.isArray(list)) continue;
      for (const n of list) {
        out.push({
          key: `${d.id}/${n.ns.join("/")}/${n.kind}/${n.name}`, group: "Objects", label: n.name, detail: `${n.kind} · ${dsLabel(d)} · ${n.ns.join(".")}`, icon: <EngineBadge engine={d.engine} />,
          run: () => (DATA.includes(n.kind) ? openTab({ kind: "data", ds: d.id, ns: n.ns, object: n.name, objectKind: n.kind as "table" }) : openTab({ kind: "ddl", ds: d.id, ns: n.ns, object: n.name, objectKind: n.kind as "table" })),
        });
      }
    }
    const act = (label: string, run: () => void, detail?: string): SearchItem => ({ key: "a:" + label, group: "Actions", label, detail, run });
    if (activeDs && activeDs.engine !== "kafka") out.push(act("New Query Console", () => newConsole(activeDs.id, active?.ns), dsLabel(activeDs)));
    out.push(
      act("Data Sources", () => openDialog({ kind: "datasources" })),
      act("Settings", () => openDialog({ kind: "settings" })),
      act("Query History", () => openDialog({ kind: "history" })),
      act("Terminal", showTerminal, "Alt+F12"),
      act(`Switch Theme to ${settings.theme === "darcula" ? "Light" : "Darcula"}`, () => useStore.setState({ settings: { ...settings, theme: settings.theme === "darcula" ? "light" : "darcula" } })),
      act("Close All Tabs", () => closeTabs(() => false)),
    );
    if (activeDs && active && ((isSql(activeDs.engine) && !readOnly(activeDs.engine)) || activeDs.engine === "redis")) out.push(act("Run Script…", () => openDialog({ kind: "runScript", ds: activeDs.id, ns: active.ns })));
    if (active) out.push(act("Copy Link to Current Tab", () => copyText(location.origin + tabUrl(active), "link")));
    if (activeDs) for (const t of templatesFor(activeDs.engine, custom)) out.push({ key: "t:" + t.engine + t.abbr, group: "Live Templates", label: t.abbr, detail: t.description, run: () => insertTemplate(activeDs.id, t.text) });
    return out;
  }, [datasources, names, tree, redisScan, separator, custom, active?.id, activeDs?.id, settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const loading = Object.values(names).some((v) => v === "loading");
  // cmdk only scores mounted items, so match the full catalog before taking the Top N.
  const value = (i: SearchItem) => `${i.label} ${i.detail ?? ""} ${i.key}`;
  const score = (i: SearchItem) => defaultFilter(value(i), q, []);

  return (
    <Dialog.Root open onOpenChange={(o) => !o && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/20" />
        <Dialog.Content aria-describedby={undefined} className="fixed top-[14%] left-1/2 z-50 w-[660px] max-w-[94vw] -translate-x-1/2 overflow-hidden rounded-lg border border-line bg-panel shadow-2xl dark:border-[#4e5157]">
          <Dialog.Title className="sr-only">Search Everywhere</Dialog.Title>
          <Command loop>
            <div className="flex items-center gap-2 border-b border-line px-3">
              <Search className="size-4 text-muted" />
              <Command.Input autoFocus value={q} onValueChange={setQ} placeholder="Search objects, actions and live templates" className="h-10 flex-1 bg-transparent outline-none placeholder:text-muted" />
              {loading && <span className="text-[11px] text-muted">loading names…</span>}
              <Kbd>Esc</Kbd>
            </div>
            <Command.List className="max-h-[420px] overflow-auto p-1">
              <Command.Empty className="p-4 text-muted">Nothing found</Command.Empty>
              {(["Objects", "Actions", "Live Templates"] as const).map((g) => (
                <Command.Group key={g} heading={g} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:text-muted">
                  {items.filter((i) => i.group === g && (!q || score(i) > 0)).sort((a, b) => (q ? score(b) - score(a) : 0)).slice(0, q ? 300 : g === "Objects" ? 10 : 30).map((i) => (
                    <Command.Item key={i.key} value={value(i)} onSelect={() => { close(); i.run(); }} className="flex h-7 cursor-default items-center gap-2 rounded px-2 data-[selected=true]:bg-accent data-[selected=true]:text-accent-fg">
                      {i.icon}
                      <span className={cn("truncate", g === "Live Templates" && "font-mono")}>{i.label}</span>
                      {i.detail && <span className="ml-auto truncate pl-4 text-[12px] opacity-60">{i.detail}</span>}
                    </Command.Item>
                  ))}
                </Command.Group>
              ))}
            </Command.List>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}