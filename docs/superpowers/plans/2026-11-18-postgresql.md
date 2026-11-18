# PostgreSQL 17 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run My Expenses on PostgreSQL 17 instead of SQLite, with tests on PGlite, and cut the live server over.

**Architecture:** Drizzle pg-core schema; `pg` pool in production, PGlite swapped in by `vi.mock` in tests; every
transaction goes through one helper that takes an advisory lock; a one-off TypeScript script copies and verifies
the SQLite data; compose adds `db`, `pgadmin` (profile `admin`) and `tools` (profile `tools`).

**Tech Stack:** Next.js 16.4.6, drizzle-orm 0.45, drizzle-kit 0.31, pg 8, @electric-sql/pglite, vitest 5, Node 26, postgres:17, dpage/pgadmin4, Caddy.

**Spec:** `docs/superpowers/specs/2026-11-18-postgresql-design.md`

## Global Constraints

- PostgreSQL only; no SQLite code path left in `src/` (the import script reads SQLite with `node:sqlite`).
- App-table millisecond columns are `bigint({ mode: 'number' })`; money stays `integer` sen; Better Auth dates are `timestamp({ withTimezone: true, mode: 'date' })`.
- `bigint` (OID 20) and `numeric` (OID 1700) results parse to JS numbers in both drivers, from one shared map.
- Database locale: `--locale-provider=builtin --locale=C.UTF-8`.
- Every `db.transaction` goes through `transaction()` in `src/db/transaction.ts`.
- Ports bind to 127.0.0.1 only. Secrets are generated on the server and never printed.
- No em dash in any text written. Commit messages end with the Co-Authored-By line.

## Review Focus

1. Two requests at the same moment (double-tap sign-in, two people paying the same debt): the second must see the first's write. Test in Task 1 (lock serialises overlapping transactions).
2. A count or sum coming back as a string ("1500" + 200 = "1500200"): Task 1 asserts `typeof` number for `count(*)` and `sum()`.
3. Names sorting differently on the server than in tests (upper/lower case): Task 6 checks `'B' < 'a'` on the Docker database.
4. SQLite data that PostgreSQL refuses (orphan row, value too big, extra column): Task 5 tests that the import rolls back and reports it.
5. App started before PostgreSQL accepts connections: Task 6 `depends_on: condition: service_healthy`, checked with `docker compose up` from cold.

---

### Task 1: Schema, client and PGlite test harness

**Files:**
- Modify: `package.json` (add `pg`; dev: `@electric-sql/pglite`, `@types/pg`; remove `better-sqlite3`, `@types/better-sqlite3`)
- Modify: `src/db/schema.ts` (pg-core, types per spec section 4, `chat_messages.seq` identity)
- Create: `src/db/number-parsers.ts`, `src/db/transaction.ts`
- Modify: `src/db/client.ts`; delete `src/db/migrate.ts`
- Modify: `drizzle.config.ts` (`dialect: 'postgresql'`, `dbCredentials.url: process.env.DATABASE_URL`)
- Replace: `drizzle/*` with one generated PostgreSQL migration
- Create: `tests/helpers/pglite-client.ts`; Modify: `tests/setup.ts`, `tests/helpers/db.ts`, `tests/db.test.ts`

**Interfaces:**
- Produces: `db: Db` and `runMigrations(): Promise<void>` from `@/db/client`; `type Db = PgDatabase<PgQueryResultHKT, typeof schema>`.
- Produces: `transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>` and `type Tx` from `@/db/transaction`.
- Produces: `numberParsers: Record<number, (value: string) => number>` from `@/db/number-parsers`.

- [ ] Step 1: Rewrite `tests/db.test.ts`: every expected table exists (`information_schema.tables`); `runMigrations()` twice resolves; `resetDb()` empties; `select count(*)` and `select sum(total_sen)` come back `typeof 'number'`; a second `role = 'owner'` user insert rejects; two overlapping `transaction()` calls run one after the other (the second sees the first's insert); importing the real client module (`vi.importActual`) with no `DATABASE_URL` does not throw, first use throws a message containing `DATABASE_URL`.
- [ ] Step 2: Run `npx vitest run tests/db.test.ts`; expect failures.
- [ ] Step 3: Implement schema, parsers, client (lazy `Pool`, `types.setTypeParser` from `numberParsers`, `migrate` from `drizzle-orm/node-postgres/migrator`), `transaction()` (first statement `select pg_advisory_xact_lock(<constant>)`), PGlite client (same parsers via `parsers` option, `drizzle-orm/pglite` migrator), setup mock, truncate helper; `npx drizzle-kit generate`.
- [ ] Step 4: Run `npx vitest run tests/db.test.ts`; expect PASS.
- [ ] Step 5: Commit `feat: PostgreSQL schema, client and PGlite tests`.

### Task 2: Auth modules on PostgreSQL

**Files:** `src/lib/auth/{auth,accounts,throttle,invites,owner-reset,people,viewer}.ts`; tests in `tests/auth/*`.

**Interfaces:** Consumes `db`, `transaction`, `Tx`. Exported signatures unchanged.

- [ ] Step 1: Convert tests in `tests/auth/` from `.all()/.get()/.run()` to `await` (`.get()` becomes `(await q)[0]`).
- [ ] Step 2: Run `npx vitest run tests/auth`; expect failures from the sync library code.
- [ ] Step 3: Convert the modules: `provider: 'pg'`; `db.transaction` to `transaction`; `await` every query; sync helpers taking `tx` become `async`.
- [ ] Step 4: Run `npx vitest run tests/auth`; expect PASS.
- [ ] Step 5: Commit `feat: auth on PostgreSQL`.

### Task 3: Budgets, transactions, notifications, debts, uploads

**Files:** `src/lib/{budgets,transactions,notifications,debts,starter-budgets,uploads}.ts`; tests `tests/{budgets,transactions,notifications,debts,starter-budgets,uploads,dashboard,reports,export}.test.ts`.

**Interfaces:** `insertBudget(tx: Tx, input: NewBudget): Promise<{ id: string }>` (now async). Other exported signatures unchanged.

- [ ] Step 1: Convert the tests' direct queries to `await`.
- [ ] Step 2: Run them; expect failures.
- [ ] Step 3: Convert the modules (same rules as Task 2).
- [ ] Step 4: Run them; expect PASS.
- [ ] Step 5: Commit `feat: money modules on PostgreSQL`.

### Task 4: AI modules

**Files:** `src/lib/ai/{budget,chat,settings}.ts` and their callers in `src/`; tests `tests/ai/*`, `tests/assistant-gate.test.ts`.

**Interfaces:** `readSetting(key): Promise<unknown>`, `writeSetting(key, value): Promise<void>`, `dailyBudgetMicroUsd(): Promise<number>` (now async).

- [ ] Step 1: Add test in `tests/ai/chat.test.ts`: two messages with the same `createdAt` list in insert order, oldest first and in history. Convert direct queries to `await`.
- [ ] Step 2: Run `npx vitest run tests/ai`; expect failures.
- [ ] Step 3: Order chat by `createdAt, seq`; `groupBy(aiUsage.userId, user.name)` in `usageByPersonToday`; convert the rest.
- [ ] Step 4: Run `npx vitest run tests/ai`; expect PASS.
- [ ] Step 5: Commit `feat: assistant on PostgreSQL`.

### Task 5: Import script

**Files:** Create `scripts/sqlite-to-postgres.ts`, `tests/sqlite-to-postgres.test.ts`.

**Interfaces:**
- Produces: `copySqliteToPostgres(sqlite: DatabaseSync, pg: Queryable): Promise<ImportReport>` where `Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }` and `ImportReport = { tables: { name: string; sqliteRows: number; postgresRows: number; totals: Record<string, [number, number]>; ok: boolean }[]; ok: boolean }`. Throws (and rolls back) when `ok` is false.
- CLI: `node scripts/sqlite-to-postgres.ts <path-to-app.db>` with `DATABASE_URL`; runs migrations, copies, prints the report, exit 0 only when every table is OK.

- [ ] Step 1: Tests (SQLite fixture built with the three old SQLite migrations from git `0381bf8:drizzle/*.sql` via `node:sqlite`): copies every table with equal counts and totals; booleans and auth dates convert; chat `seq` follows rowid; refuses when the target has rows; an orphan foreign key rolls back with nothing left in PostgreSQL; an unknown SQLite column stops the copy.
- [ ] Step 2: Run; expect failures.
- [ ] Step 3: Implement (catalog-driven column and FK order, one transaction, value-by-value compare).
- [ ] Step 4: Run; expect PASS.
- [ ] Step 5: Commit `feat: script to copy SQLite data into PostgreSQL`.

### Task 6: Wiring, containers, local use, docs

**Files:** `src/instrumentation.ts`, `src/lib/env.ts`, `tests/env.test.ts`, `compose.yaml`, `Dockerfile`, `.env.example`, `start.cmd`, `pgadmin/servers.json`, `docs/deploy.md`, `README.md`, `next.config.ts` (only if `pg` needs listing).

- [ ] Step 1: `env.test.ts`: `DATABASE_URL` read, `DATABASE_PATH` gone.
- [ ] Step 2: Implement; `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build` all clean.
- [ ] Step 3: Local Docker: `docker compose --profile tools build`, `docker compose up -d db`, check `select 'B' < 'a'` is true, import the laptop's `data/app.db` with the tools container, `docker compose up -d`, sign in page answers 200 on 127.0.0.1:3100.
- [ ] Step 4: Commit `feat: PostgreSQL containers, local start and docs`.

### Task 7: Server scripts (My_Server_Contabo, new files only, not committed there)

**Files:** Create `ops/myexpenses-postgres-cutover.sh`, `ops/pgadmin-tailscale.sh`; Modify `ops/hermes/apps.conf`; add the `pg_dump` line to the pending list in `docs/architecture/build-doc.js`.

- [ ] Step 1: `bash -n` both scripts; shellcheck if available.
- [ ] Step 2: Review against spec section 10 order: nothing switches before the import report is OK.

### Task 8: Cutover with the owner

- [ ] Owner approves merge to `main` and push.
- [ ] Run the cutover script in a terminal tab (owner types the sudo password).
- [ ] Verify: import report OK, site 200, pgAdmin 200 over Tailscale and nothing from the public IP, status page tiles.
