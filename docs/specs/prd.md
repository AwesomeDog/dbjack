# dbjack · PRD

## 1. Positioning and Principles

- **What**: a single-binary web database console that connects directly to MySQL / MariaDB, PostgreSQL, SQLite, SQL Server, Oracle, Elasticsearch, MongoDB, Redis, and Kafka.
- **Who**:
  - Developers: view and edit data, run queries, change schemas, move data, usually against local / test / staging databases;
  - QA: create, verify, and clean up test data; export it for review;
  - Backend projects: mount at `/admin/db` as a ready-made admin page instead of writing a CRUD back office.
  - Desktop client users: need a lightweight alternative to DataGrip and similar GUI clients, with multi engine support;
- **Architecture**: the Go backend handles only connections and sessions, execution and cancellation, metadata and DDL generation, and streaming import / export; UI, editors, and settings live in the React frontend.
- **Stack**: React, Tailwind, shadcn, Zustand, pnpm, and other SOTA tooling.
- **Differentiation**:
  - vs. DataGrip, adds web access, single-binary deployment, embedding, and deep links and drops IDE features (refactoring, VCS, debugging, ER design);
  - vs. phpMyAdmin, less UI, more engines;
  - vs. Django Admin and the like, no framework or ORM lock-in and no model registration code — it connects directly to any data store.
- **Typical flow**: find a table in Database Explorer / Search Everywhere → open it in Data Editor and enter a WHERE → edit cells → Submit (optionally Preview Pending Changes first) → run aggregates in Query Console → Export Data to CSV.

**Principles**

1. **Six jobs only**: connect, find objects, read data, edit data, change schema, move data. Anything that doesn't fit is out.
2. **Follow GUI Client**: for in-scope features, reuse its terms, entry points, and interactions as-is; don't invent new ones. Generated statements behave the same way for preview, copy, edit, and execute; preview is never mandatory.
3. **Single binary**: pure Go, no cgo, frontend assets embedded. Never shells out to mysqldump / pg_dump / mongodump / redis-cli; import / export is built in, and the only formats are SQL, CSV, JSON / ndjson, and Redis command files.
4. **Hands off the target database**: dbjack itself never creates objects in a target database (databases and tables the user creates excepted).
5. **Permissions and limits belong to the database and the deployer**: what can be executed depends solely on the database identity of the connection. No read-only mode, no read / write statement filtering, no app-level limits on connections, statement timeouts, or fetch size. No authentication, access gate, or network-exposure restriction; who can reach dbjack is up to the deployer (reverse proxy, host app). All deployment modes have identical features.
6. **Engine capabilities rule**: transactions, rollback, cancellation, connection persistence, and similar behavior depend on engine support; this is not repeated below.

## 2. Interface

Layout:

- Left: Database Explorer (across data sources)
- Center: editor tabs (Query Console, Data Editor, DDL)
- Bottom: Services tool window (Output / Result), Terminal tool window
- Status bar: execution and import / export progress

Navigation is limited to Speed Search in Database Explorer and Search Everywhere (double Shift; searches objects, actions, and Live Templates). No separate Go to Database Object / Find Action. No shortcuts that conflict with the browser; the keymap is not customizable.

## 3. Engine Capability Matrix

| | MySQL / MariaDB | PostgreSQL | SQLite | MongoDB | Redis | SQL Server | Oracle | Elasticsearch |
|---|---|---|---|---|---|---|---|---|
| Data source | Server; the database in the URI is the default | Server; the database in the URI is the default | A single file | Server / replica set / sharded cluster (read preference from the URI); the database in the URI is the default | Standalone / Cluster (auto-detected from any node) / Sentinel (`?master=` and `?sentinel=` in the URI); the DB index in the URI is the default | Server; `database=` in the URI is the default | Server (service name in the URI); the login user's schema is the default | Cluster over HTTP(S); read-only through ES SQL |
| Database Explorer hierarchy | database › tables, views, routines, triggers, events | database › schema › tables, views, materialized views, functions, sequences, types | main › tables, views, triggers | database › collections, views | DB 0–15 (cluster: 0 only) › key prefixes grouped by delimiter › keys | database › schema › tables, views, routines, triggers, sequences, types | schema › tables, views, materialized views, routines (incl. packages), triggers, sequences, types | cluster › tables (indices), views (aliases) |
| Query Console language | Multi-statement SQL | Multi-statement SQL | Multi-statement SQL | mongo shell subset + `db.runCommand({})` | Redis commands, one per line, batched via pipeline | Multi-statement T-SQL; `GO` ends a batch | Multi-statement SQL; PL/SQL blocks end with `/` | ES SQL |
| Default result view | Table | Table | Table | Tree, switchable to Table | Text / Table / Tree by type | Table | Table | Table |
| DDL source | `SHOW CREATE` | Rebuilt from system catalogs (tables / columns / indexes / constraints / sequences / types / views / functions, with dependencies and creation order) | `sqlite_schema.sql` | — | — | Rebuilt from system catalogs; modules from `sys.sql_modules` | `DBMS_METADATA` | Index mapping |
| Export / Import | SQL, CSV, JSON / ndjson | SQL, CSV (COPY), JSON / ndjson | SQL, CSV, JSON / ndjson | JSON / ndjson, CSV | Command file, JSON (import: command file only) | SQL, CSV, JSON / ndjson | SQL, CSV, JSON / ndjson | CSV, JSON / ndjson (export only) |
| Cancel execution | `KILL QUERY` | `pg_cancel_backend` | interrupt | `killOp` | Disconnect (session state lost) | Attention (driver) | Break (driver) | Abort the request |
| Explain Plan / Analyse | `EXPLAIN`; Analyse is `EXPLAIN ANALYZE` (MySQL 8.0.18+) / `ANALYZE` (MariaDB) | `EXPLAIN (FORMAT JSON)` / `(ANALYZE, FORMAT JSON)` | `EXPLAIN QUERY PLAN` | `.explain()` | — | `SHOWPLAN_XML`; Analyse is `STATISTICS XML` | `EXPLAIN PLAN` + `DBMS_XPLAN` | `EXPLAIN (PLAN EXECUTABLE)` |
| Transaction toolbar | Yes | Yes | Yes | — | — | Yes | Yes | — |
| Switch namespace | `USE` (session-scoped) | Switching database = using a session on that database; switching schema sets `search_path` | — | Switch db | `SELECT n` (not on cluster) | `USE` (session-scoped); the schema only qualifies names | `ALTER SESSION SET CURRENT_SCHEMA` | — |

**Protocol-compatible databases**: same URI scheme, treated as that engine.

- `mysql://`: TiDB, OceanBase (MySQL mode), PolarDB-MySQL / TDSQL-C, Aurora MySQL, Percona, PlanetScale / Vitess, Doris / StarRocks.
- `postgres://`: Supabase, Neon, TimescaleDB, Citus, Aurora PG, PolarDB-PG, YugabyteDB.

## 4. Features

### 4.1 Data Sources and Sessions

- **Data sources**: predefined only via config file / command line / environment variables (§5); changes take effect after restart. The UI never adds, edits, or deletes them. SSL / TLS, connect timeout, read preference, etc. are passed as URI parameters (PG `sslmode`, MySQL `tls`, Mongo `tlsCAFile`, Redis `rediss://`); no UI settings.
- **Data Sources dialog**: read-only; shows Name, masked connection info, Color, and origin (config file path / environment variable name / command line); supports Test Connection. Data Source Color applies to tabs, Database Explorer nodes, and editors.
- **Sessions**: each Query Console / Data Editor tab has its own session, opened on first execution. Sessions are not exposed in the UI: no creating, switching, or sharing. Operations within a session run serially; a session closes after the page has been disconnected for more than 5 minutes.
- **Workspace**: open tabs and unexecuted Query Console text are restored on reload / reopen. Sessions are not: a new one opens on the next execution, and prior transaction and connection state is lost.
- **Settings** (stored locally in the browser, not on the server): page size (default 500), confirmation policy, theme Light / Darcula, custom Live Templates.

### 4.2 Database Explorer

- **Loading**: metadata is introspected lazily and cached; Refresh a single node or everything; after DDL succeeds from Query Console or a Modify dialog, the owning namespace refreshes automatically; Speed Search filters the tree.
- **Search**: the first Search Everywhere against a data source fetches object names (names only) for all its namespaces at once; for Redis, only databases and prefixes are searchable.
- **Hover**: shows estimated row count / size from statistics, never `COUNT(*)`; hidden for engines without statistics.
- **Context menu**: Edit Data (same as double-click), New › Query Console (with the current context), Copy Reference, SQL Scripts (generate engine-specific SELECT / INSERT / DDL / DROP into Query Console or the clipboard), Drop, Truncate, Rename, Export Data, Import Data from File, Copy Table to. With multiple objects selected, Export Data / Copy Table to process them all at once. Dropping a database-level object (`DROP DATABASE` / `dropDatabase` / `FLUSHDB`) requires typing the database name or index.
- **Create / Modify** (Database / Schema / Table): Create and Modify share the same fields; non-modal; generated statements can be previewed, edited, and executed. Mongo Create Database / Collection takes only a name (creating a database also creates a collection); everything else goes through Query Console.
- **Other objects** (views, routines, triggers, events, sequences, types): listed only, viewed via Go to DDL. To change a definition, open its DDL in Query Console, add `OR REPLACE` / `DROP` yourself, and execute. PG materialized views: Refresh from the context menu.
- **Admin tasks** (server processes / active sessions and Kill, data source overview, users and privileges, server variables / status, cross-table value search) all use built-in Live Templates (§4.3); no UI.

### 4.3 Query Console

- **Editing**: per-engine highlighting and completion — SQL keywords / objects / columns (alias-aware) / functions, Redis commands and arguments, Mongo collections / methods / operators; Reformat Code, comment toggling, Find / Replace, multiple carets.
- **Execution**: `Ctrl/Cmd+Enter` executes the statement at the caret / the selection / everything; multiple statements yield multiple results; on error, stop or skip. Stop or a page disconnect requests cancellation; if the engine doesn't support it or cancellation fails, an explicit error is shown.
- **Execute to File**: executes and streams the result into a file, with the same formats and options as Export Data (§4.7), bypassing browser memory.
- **Namespace**: the toolbar switches MySQL database, PG database and schema, Mongo db, and Redis DB, scoped to this tab's session; switching PG database moves to a session on the target database. Data Editor is always bound to a specific object.
- **Transactions**: Tx: Auto / Tx: Manual and Commit / Rollback exist only for SQL engines, scoped to this tab's session.
- **Output**: affected rows, duration, warnings (`SHOW WARNINGS` / NOTICE); errors point to the line.
- **Query History**: per data source, stored locally in the browser; searchable and re-runnable.
- **Dangerous statements**: warnings and confirmations follow Settings; full-scan commands such as Redis `KEYS` suggest `SCAN` instead.
- **Inspections and quick fixes**: live warnings in the editor for `UPDATE` / `DELETE` without `WHERE`, `DROP` / `TRUNCATE`, Redis `KEYS` / `FLUSHDB`, and Mongo wide deletes or drops; quick fixes (Add `WHERE 1 = 0`, Replace with SCAN, Comment out) are available on hover, in the lint panel, or with `Alt+Enter`. The pre-execute confirmation follows Settings independently.
- **Live Templates**: expand via abbreviation + Tab, or insert from Search Everywhere / the menu; fill `$name$` variables one by one. Built in per engine and customizable (stored locally in the browser). Built-in ops templates replace admin UIs:
  - MySQL: process list and Kill, largest tables, grants, variables / status, `ANALYZE / OPTIMIZE`
  - PG: active sessions and lock waits, terminate session, table bloat, index usage, role grants, `VACUUM / REINDEX`
  - SQLite: common `PRAGMA`s, `integrity_check`, `VACUUM`
  - Mongo: `currentOp / killOp`, `dbStats / collStats`, `$indexStats`, profiler, `createUser`, `collMod`, `createIndex`
  - SQL Server: active requests and `KILL`, blocking, table sizes, permissions, `sys.configurations`, `UPDATE STATISTICS` / index rebuild
  - Oracle: `v$session` and `KILL SESSION`, blocking, segment sizes, grants, `v$parameter`, invalid objects, `DBMS_STATS`
  - Elasticsearch: `SHOW TABLES / COLUMNS / FUNCTIONS`, top values, `MATCH`
  - Redis: `INFO`, `SLOWLOG GET`, `CLIENT LIST`, big key scan, `ACL LIST`, `CONFIG GET`
- **Explain**: Explain Plan only produces the plan; Explain Analyse actually executes the statement (writes included) and is available only where the engine supports it. Results are shown as Table / JSON / Text.

### 4.4 Data Editor

- **Browsing**: pagination; column sorting (clicking a header changes ORDER BY), visibility, and width; shows the generated query, which can be opened in Query Console. By default only the current page's row count is shown; click the row counter / Last Page to get the exact total.
- **Filtering**: SQL uses the WHERE / ORDER BY fields; Mongo uses filter / projection / sort JSON; Redis uses MATCH within a key; context menu Filter by = / ≠ this value.
- **Related Rows**: right-clicking a cell whose column belongs to a foreign key offers Go to Related Rows, which opens the referenced table in a Data Editor tab filtered to that key's value (composite keys and cross-schema references included).
- **Editing**: changes are highlighted and staged; Submit sends them; Revert discards selected or all changes. Preview Pending Changes is optional; if you rewrite the generated DML, it runs separately in Query Console, not as a grid Submit. Add Row / Clone Row / Delete Rows are submitted together; Record View for form entry. Row identification, editability, and validation follow GUI Client.
- **Submit semantics**: for SQL engines, Submit commits under Tx: Auto; under Tx: Manual, Submit ≠ Commit — use Submit and Commit, or Rollback. Mongo / Redis Submit takes effect immediately.
- **Value Editor**: text, JSON (tree + edit), hex, image preview, Set NULL / Set DEFAULT; large values load on demand.
- **Mongo**: Tree / Table (columns flattened from sampled documents) / Text views; edit whole documents or single fields as Extended JSON; add / clone / delete documents.
- **Redis**: type-specific editing for string / hash / list / set / zset / stream, paginated via HSCAN / SSCAN / ZSCAN / LRANGE / XRANGE; add / edit / remove members, TTL, rename, delete; the header shows type, TTL, and length, plus encoding and memory when available.

### 4.5 Table Structure

- **View**: Database Explorer child nodes list columns (name / type / nullable / default / comment), indexes, keys and foreign keys, and triggers (indexes for Mongo). Go to DDL opens a read-only DDL tab that can be copied or opened in Query Console.
- **Modify**: Create / Modify Table adds, changes, and drops columns, indexes, foreign keys, and check constraints, plus table options and partitions; available fields vary by engine. The change script and any required rebuild script (including SQLite table rebuilds) can be previewed and edited before execution.
- **Mongo**: create indexes by writing the spec in Query Console (`createIndex` template); Drop from an index node's context menu.
- **Maintenance** (ANALYZE / OPTIMIZE / CHECK / VACUUM / REINDEX) uses Live Templates.

### 4.6 Result

- **Display**: virtual scrolling (smooth at 100k rows), column type icons, NULL / binary / long-text rendering; Table / Tree / Text views cover Redis RESP and Mongo documents; clicking a header sorts locally within the page; local filtering as well.
- **Fetching**: next page / fetch more; fetching all requires confirmation, and the dialog suggests Execute to File for large results; multiple results open in multiple tabs, with Pin Tab to keep one from being replaced. Editability and editing match Data Editor (§4.4). Fetching re-executes the statement and replaces the grid with one consistent snapshot; the re-read after Submit does the same.
- **Copy**: copies only the selection on the current page, through Data Extractors to the clipboard — TSV, CSV, JSON, SQL Inserts, Markdown, One-Row (usable as an `IN (…)` list). For full results, use Export Data or Execute to File (§4.7).

### 4.7 Import / Export

- **Export Data**: the source is tables / collections / databases / multiple selected objects, Data Editor's current filter, or a Result's full result set (not limited to the current page or fetched rows); Execute to File uses the same formats. Exporting a Result re-executes the statement, so the file may differ from the rows in the grid; the dialog confirms before it runs.
  - SQL: structure + data / structure only / data only, multi-row INSERT, batch size
  - CSV: separator / quotes / header / BOM
  - JSON / ndjson
  - Column selection; gzip for a single object, zip for multiple (one file per object); available formats vary by engine (§3)
  - Always streamed as a download, with progress and cancellation in the browser's download manager; no server memory or disk used
- **Run Script**: upload / drag and drop a SQL file (SQL engines) or command file (Redis) for streaming execution; on error, stop or continue; optional single transaction. For pasted text, just use Query Console.
- **Import Data from File**: target an existing or new table; configure header / separator, column mapping and types (detected values are editable); preview source data, target data, and DDL. CSV → SQL table (batched INSERT / PG COPY) or Mongo collection; JSON / ndjson → Mongo (batched `insertMany`) or SQL table.
- **Copy Table to**: reuses the Import Data from File mapping UI; within a data source (structure / structure + data) or across data sources (same engine; tables / collections / key prefixes); multi-select in Database Explorer copies many at once — i.e. "pull the test database down to local".
- All three run in the current page: uploads are streamed, the status bar shows progress, and they can be canceled; a page disconnect requests cancellation; if the engine doesn't support it or cancellation fails, an explicit error is shown.

### 4.8 Engine-Specific

- **MySQL / MariaDB**: multiple result sets from stored procedure `CALL`; `SHOW WARNINGS` attached automatically when warnings exist; charset-aware; MariaDB differences absorbed by the driver.
- **PostgreSQL**: schemas and `search_path`; sequences, enums, and custom types displayed; COPY; NOTICE capture; psql meta-commands unsupported (Live Templates replace `\d` etc.).
- **SQLite**: the data source is a file path on the machine running dbjack (`file:` URI, relative to the working directory), one file per data source; `ATTACH` works in Query Console but doesn't appear in Database Explorer; pure Go driver.
- **MongoDB**: Query Console supports
  - `db.<coll>.find / findOne / countDocuments / estimatedDocumentCount / distinct / aggregate / insertOne / insertMany / updateOne / updateMany / replaceOne / deleteOne / deleteMany / createIndex / dropIndex / getIndexes / drop`, chained `.sort / skip / limit / project / explain`
  - `db.getCollection()`, `db.runCommand / adminCommand`, `use <db>`, `show dbs / collections`
  - Arguments in relaxed JSON (unquoted keys, single quotes, trailing commas, comments) + `ObjectId / ISODate / Date / NumberLong / NumberDecimal / UUID / BinData`
  - No variables, functions, loops, `forEach`, `print`, transactions, or GridFS
- **SQL Server**: databases and schemas; `GO` on its own line ends a batch (routine / trigger bodies run to it); Tx: Manual uses `IMPLICIT_TRANSACTIONS`; comments are `MS_Description` extended properties.
- **Oracle**: a schema is a user (Oracle-maintained schemas hidden); PL/SQL blocks and `CREATE PROCEDURE / FUNCTION / PACKAGE / TRIGGER / TYPE` end with `/`; sessions use ISO `NLS_DATE_FORMAT` / `NLS_TIMESTAMP_FORMAT`.
- **Elasticsearch**: the URI is the cluster's HTTP(S) endpoint as copied from the console (e.g. Elastic Cloud "Copy endpoint"; Cloud ID unsupported) plus credentials — `https://elastic:pass@host` or `https://host?api_key=<encoded key>`; TLS via `tlsCAFile` / `tlsInsecure`. Read-only through ES SQL (no Data Editor editing, Modify, Import, Copy Table, or Run Script); data paging reads past the skipped rows since ES SQL has no OFFSET.
- **Redis**: Query Console follows redis-cli quoting rules, one result per command. Key browsing builds a tree from SCAN + pattern + delimiter (default `:`, changeable in the Database Explorer toolbar, stored locally in the browser); node counts reflect scan progress — "Continue Scanning" rather than one full scan; type / TTL / size are fetched in pipelined batches. ACL usernames supported (`redis://user:pass@host`); modules such as RedisJSON / RediSearch unsupported.
- **Kafka**: `kafka://[user:pass@]host:port[,host:port…]`, SASL via `?sasl=plain|scram-sha-256|scram-sha-512` (PLAIN when credentials are given), TLS via `tls=true` / `tlsCAFile` / `tlsInsecure`. Follows DataGrip's Kafka plugin: Database Explorer lists topics and consumer groups; a topic opens a Consumer (Key / Value types, Start from, Limit, Filter, Partitions; records stream into the grid until the limit or Stop), Create Producer opens a Producer tab (Key / Value, Headers, Partition, Compression, Idempotence, Acks), a consumer group shows committed offsets and lag; New Topic / Clear Topic / Delete Topic / Delete Consumer Group from the context menu; Go to DDL shows partitions and configuration. No Query Console or Schema Registry.

### 4.9 Terminal

One shell on the dbjack host per tab; a default shell, others pickable from the installed ones.

## 5. Deployment, Configuration, Embedding, and Deep Links

- **Distribution**:
  - Single binary: Linux / macOS / Windows × amd64 / arm64, cold start < 1 s
  - Docker image: `WORKDIR /data`, no baked-in settings
  - Go library: the host mounts an `http.Handler`; `Options` = `BasePath` + data source list; reads no config file / environment variables / command line; logs via `slog.Default()`
- **Configuration** has only three items: `listen`, `base_path`, and data sources. Data sources come from three origins — config file `datasources[]`, positional command-line arguments, and environment variables `DBJACK_DATASOURCE[_<NAME>]` — always as native URIs, never written back from the UI. Authentication, TLS, network exposure, and proxy timeouts are handled by the reverse proxy / host.

### 5.1 Config File

YAML; every key is optional.

- **Lookup order**: the path from `--config` / `DBJACK_CONFIG` (error if missing) → `dbjack.yaml` in the working directory → `$XDG_CONFIG_HOME/dbjack/config.yaml` (default `~/.config/…`, same on all platforms). If none exists, an empty config is used; nothing is created.
- **Loading**: read once at startup; no watching, no writing back, no pre-connecting. Strict parsing: unknown keys, type mismatches, or invalid URIs fail startup and name the offending field; the startup log prints the chosen file path and how it was found.

| Key | Default | Constraints |
|---|---|---|
| `listen` | `127.0.0.1:1618` | `host:port`; any address allowed |
| `base_path` | `/` | Starts with `/`; trailing `/` stripped |
| `datasources[].name` | Empty | May be empty or duplicated; if non-empty, `[A-Za-z0-9_-]{1,64}`; display only |
| `datasources[].uri` | Required | Native URI, scheme ∈ `mysql` · `postgres` / `postgresql` · `file` · `sqlserver` · `oracle` · `http` / `https` (Elasticsearch) · `mongodb` / `mongodb+srv` · `redis` / `rediss` · `kafka`; `file:` relative to the working directory; credentials may be in the URI |
| `datasources[].color` | None | `red` `orange` `yellow` `green` `blue` `purple` |

- **Short id**: the first 8 hex digits of the SHA-256 of the full `uri`; never written to config. Credentials only feed the hash and never appear in URLs. Deep links and the workspace locate data sources by id; when the `uri` changes, so does the id, and old links and workspaces are not migrated.
- **Display**: Database Explorer shows `name` with the host / IP from the `uri` (the file basename if there is no host).
- **Conflicts**: duplicate URIs / short ids after merging the three origins are an error that lists each origin with masked connection info; the user fixes it. No automatic dedup, id change, or override.

### 5.2 Command Line and Environment Variables

`dbjack [options] [URI …]`, no subcommands.

- **Options**: `--config` `--listen` `--base-path` `--help` `--version`. Config keys, options, and environment variables map by name (`base_path` → `--base-path` → `DBJACK_BASE_PATH`); environment variables all use the `DBJACK_` prefix.
- **Data source names**: `<NAME>` in `DBJACK_DATASOURCE_<NAME>` is the `name` (uppercase, `-` as `_`); `DBJACK_DATASOURCE` and positional arguments have an empty `name`.
- **Precedence**: scalars take command line > environment variables > config file > built-in defaults; data sources from all three origins are combined.
- **Startup**: parse command line → environment variables → locate and read config → merge → validate; exit non-zero on error. Prints the access URL to stderr and opens the browser automatically when listening on loopback.

### 5.3 Fixed Behavior (Not Configurable)

- Sessions close 5 minutes after the page disconnects (§4.1).
- Logs go to `$XDG_STATE_HOME/dbjack/dbjack.log` (default `~/.local/state/…`, same on all platforms), masked, fixed level; stderr prints startup info.

### 5.4 Examples

Pick by what sits in front of dbjack, which has no authentication of its own (§1 principle 5).

#### 5.4.1 **Local** — just you, on your machine: single binary, zero config, loopback, browser opens automatically:

```sh
dbjack file:./app.db mysql://root@127.0.0.1:3306/app redis://127.0.0.1:6379
```

#### 5.4.2 **Server** (recommended whenever others can reach it) — standalone container behind a reverse proxy that handles authentication; `DBJACK_BASE_PATH` lets it share a domain with an app:

```sh
docker run -p 1618:1618 \
  -e DBJACK_LISTEN=0.0.0.0:1618 \
  -e DBJACK_BASE_PATH=/admin/db \
  -e DBJACK_DATASOURCE_TEST="postgres://dev:***@pg-test:5432/app" \
  -e DBJACK_DATASOURCE_PROD="mysql://ro_user:***@10.0.0.5:3306/shop" \
  ghcr.io/awesomedog/dbjack
```

#### 5.4.3 **Embedded, Go** — in-process `http.Handler` mounted by the host app, behind its middleware:

```sh
# web/dist is embedded but not committed, so `go get` alone cannot build: build it in a clone and replace
git clone --depth 1 https://github.com/AwesomeDog/dbjack ../dbjack
pnpm -C ../dbjack/web install && pnpm -C ../dbjack/web build
go mod edit -replace github.com/AwesomeDog/dbjack=../dbjack && go mod tidy
# Optional: go mod vendor — copies the built frontend into vendor/, so CI needs neither the clone nor Node
```

```go
import "github.com/AwesomeDog/dbjack"

// DataSource has the same three fields as datasources[]
h, err := dbjack.New(dbjack.Options{BasePath: "/admin/db",
    DataSources: []dbjack.DataSource{{Name: "main", URI: os.Getenv("MAIN_DB_URI")}}})
if err != nil { log.Fatal(err) }
mux.Handle("/admin/db/", h)
```

#### 5.4.4 **Embedded, other stacks** (supported; prefer Server) — sidecar process routed by the host app, so its middleware applies. Spring Boot example; needs Spring Cloud Gateway Server MVC 5.1+ and `spring-boot-starter-websocket`:

```dockerfile
COPY --from=ghcr.io/awesomedog/dbjack:latest /dbjack /usr/local/bin/dbjack
```

```java
ProcessBuilder pb = new ProcessBuilder("dbjack", "--listen", "127.0.0.1:1618", "--base-path", "/admin/db");
pb.environment().put("DBJACK_DATASOURCE_MAIN", System.getenv("MAIN_DB_URI")); // env, not argv: keeps credentials out of ps
pb.inheritIO().start();

@Bean
RouterFunction<ServerResponse> dbjack() {
    return route("dbjack").route(path("/admin/db", "/admin/db/**"), http()) // keep the prefix; proxies WebSocket too
        .before(uri("http://127.0.0.1:1618"))
        .before(removeRequestHeader("Origin")) // dbjack checks Origin against the proxied Host
        .build();
}
```

### 5.5 Deep Links

The URL is the state: `{base}/{tab}/{datasource}/{namespace…}/{object}?{state}`

- `base`: the `base_path`
- `tab`: `data` | `ddl` | `console` (console paths stop at the namespace)
- `datasource`: `name@id`; the server locates by `id` only; `name` is just a hint and can be anything; generated links use the current display name
- `namespace`: MySQL `{db}` · PG / SQL Server `{db}/{schema}` · SQLite / Oracle `{schema}` · Elasticsearch `{cluster}` · Mongo `{db}` · Redis `{dbIndex}` · Kafka none
- `state`: data uses `okind` (object kind) `filter` `order` `page` `size` `projection`; `ddl` uses `okind`; console `q` is accepted on hand-written links only (prefilled, never auto-executed) and is never generated into a link. Parameter names are shared across all engines; values are the raw text of the engine's corresponding input field

| Scenario | URL (illustrative ids, not URL-encoded) |
|---|---|
| Orders for user 42 (PG) | `/admin/db/data/main@6f3a9c21/app/public/orders?filter=user_id = 42&order=created_at DESC` |
| Same (Mongo) | `/admin/db/data/events@2b81de40/shop/orders?filter={userId: 42}&order={createdAt: -1}` |
| Session key (Redis) | `/admin/db/data/cache@7c05af13/0/session:42` |
| Table DDL (SQLite, empty name) | `/admin/db/ddl/@9e42b7ac/main/users` |
| Prefilled aggregate query | `/admin/db/console/main@6f3a9c21/app/public?q=SELECT count(*) FROM orders` |

## 6. Runtime and Constraints

- **Security**: credentials stay on the Go side and are never sent to the browser; cell content is never rendered as HTML.
- **Runtime**: single-process HTTP server; modern browsers, JS required.
- **Storage**: data sources in configuration (§5); Settings, Query History, custom Live Templates, and the workspace stored locally in the browser; the server holds only in-process session and execution state, cleared on restart.
- **Engine versions**: MySQL 5.7+ / MariaDB 10.3+; PostgreSQL 12+; SQLite bundled with the driver; SQL Server 2012+; Oracle 12.2+; Elasticsearch 7.10+ with SQL enabled; MongoDB 4.4+ (driver compatible down to 3.6); Redis 5+ (ACL requires 6+); Kafka 2.4+.
- **Performance**: a 1 GB SQL file imports via streaming with flat memory; 100k-row results scroll smoothly.

## 7. Out of Scope

- **Ops and administration**: DBA operations (replication, binlog, HA, backup scheduling, monitoring and alerting); admin panels for server sessions / overview (use Live Templates); user management UI.
- **Sessions and security**: dbjack session management (creating / switching / sharing sessions); authentication / access gate / TLS termination; app-level read-only mode and timeouts; built-in accounts and RBAC.
- **Analytics and modeling**: BI / reports / charts / aggregate views; ETL / sync; ER diagrams; Explain visualization.
- **Editor and IDE**: User Parameters; IDE features (refactoring, VCS, debugging, copy as code); theme customization; custom keymaps; plugin system.
- **Formats and engines**: long-tail import / export formats; Mongo JS scripts / transactions / GridFS; Redis modules.
