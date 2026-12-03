import { javascript } from "@codemirror/lang-javascript";
import { MSSQL, MySQL, PLSQL, PostgreSQL, SQLite, StandardSQL, sql, type SQLDialect } from "@codemirror/lang-sql";
import CodeMirror from "@uiw/react-codemirror";
import { isSql, type Engine } from "../lib";
import { useStore } from "../store";

const DIALECTS: Partial<Record<Engine, SQLDialect>> = { mysql: MySQL, postgres: PostgreSQL, sqlite: SQLite, sqlserver: MSSQL, oracle: PLSQL, elasticsearch: StandardSQL };

export const sqlDialect = (e: Engine) => DIALECTS[e] ?? StandardSQL;

export function language(e: Engine) {
  if (isSql(e)) return [sql({ dialect: sqlDialect(e), upperCaseKeywords: true })];
  if (e === "mongodb") return [javascript()];
  return [];
}

export function CodeBox({ value, onChange, engine, height = 160 }: { value: string; onChange?: (v: string) => void; engine: Engine; height?: number }) {
  const theme = useStore((s) => s.settings.theme);
  return (
    <div className="overflow-hidden rounded-md border border-line bg-editor" style={{ height }}>
      <CodeMirror value={value} onChange={onChange} editable={!!onChange} height={`${height}px`} theme={theme === "darcula" ? "dark" : "light"} extensions={language(engine)} basicSetup={{ foldGutter: false, lineNumbers: true, searchKeymap: false }} />
    </div>
  );
}