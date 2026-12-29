import CodeMirror from "@uiw/react-codemirror";
import { Copy, RefreshCw, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import { language } from "../components/CodeBox";
import { copyText } from "../components/Grid";
import type { DataSource } from "../lib";
import { api, tintStyle } from "../lib";
import type { DdlTab } from "../store";
import { newConsole, useStore } from "../store";
import { Button, IconButton } from "../components/ui";

export function DdlView({ tab, d }: { tab: DdlTab; d: DataSource }) {
  const theme = useStore((s) => s.settings.theme);
  const version = useStore((s) => s.metaVersion);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = () => {
    setText(null);
    setError("");
    api<{ ddl: string }>("meta/ddl", { ds: d.id, ns: tab.ns, kind: tab.objectKind, object: tab.object }).then((r) => setText(r.ddl), (e) => setError(e.message));
  };
  useEffect(load, [tab.object, tab.ns.join("/"), tab.objectKind, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const source = { mysql: "SHOW CREATE", postgres: "rebuilt from system catalogs", sqlite: "sqlite_schema.sql", sqlserver: "rebuilt from system catalogs", oracle: "DBMS_METADATA", elasticsearch: "index mapping", mongodb: "—", redis: "—", kafka: "topic configuration" }[d.engine];
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-panel px-2">
        <span className="px-1 font-medium">{tab.object}</span>
        <span className="text-muted">· read-only · {source}</span>
        <div className="flex-1" />
        <IconButton title="Refresh" onClick={load}><RefreshCw /></IconButton>
        <Button variant="ghost" disabled={!text} onClick={() => copyText(text ?? "", "DDL")}><Copy className="size-4" />Copy</Button>
        {d.engine !== "kafka" && <Button variant="ghost" disabled={!text} onClick={() => newConsole(d.id, tab.ns, text ?? "")}><SquareTerminal className="size-4" />Open in Console</Button>}
      </div>
      <div className="relative min-h-0 flex-1" style={tintStyle(d)}>
        {error ? <div className="p-4 text-danger">{error}</div> : text === null ? <div className="p-4 text-muted">Loading…</div> : (
          <CodeMirror value={text} readOnly editable={false} height="100%" className="absolute inset-0" theme={theme === "darcula" ? "dark" : "light"} extensions={language(d.engine)} basicSetup={{ foldGutter: false, highlightActiveLine: false, searchKeymap: false }} />
        )}
      </div>
    </div>
  );
}