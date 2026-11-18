# Move the database from SQLite to PostgreSQL 17: Design

Date: 2026-11-18
Status: approved by owner, 2026-11-18

Decisions marked "(my call)" were made by the designer, not the owner. The owner can change any of them.

## 1. Intent

The owner wants to learn PostgreSQL and look at the household's data through a proper database UI.
The app moves from one SQLite file to a PostgreSQL 17 server running next to it in Docker, and the
live server at https://myexpenses.sathes7.duckdns.org is cut over to it today, with 10 to 15 minutes
of downtime.

### Success looks like

- The live app runs on PostgreSQL, with every row it had in SQLite: per-table row counts and money
  totals match, checked by a script before the app is switched.
- People who are signed in stay signed in after the switch (sessions are copied too).
- pgAdmin opens at https://contabo.tail56dc92.ts.net:8444 from devices on the tailnet, and nowhere else.
- All tests pass on the Windows laptop without Docker.
- Going back to SQLite is written down and takes a few minutes.

### Non-goals

- Supporting SQLite and PostgreSQL side by side. SQLite support is removed.
- Changing what the app does or shows. Every page behaves as before.
- The off-site backup (restic). It stays a separate task; a nightly `pg_dump` is added to its to-do list.
- Moving receipt photos into the database. They stay files in the `my-expenses_data` volume.

## 2. Decisions already made by the owner

1. PostgreSQL 17 runs as service `db` in the app's `compose.yaml`, with its data in a new named
   volume. Port 5432 is published on 127.0.0.1 only. The database password is generated on the
   server, kept in `/root/my-expenses/.env` (root only) and never printed.
2. The UI is pgAdmin 4, reachable only over Tailscale at `https://contabo.tail56dc92.ts.net:8444`
   through Caddy, following the existing Caddy pattern (`# tailscale-only` tag, `@outside` abort,
   candidate file validated before it replaces the real one).
3. PostgreSQL only. SQLite support is dropped.
4. Tests move to PGlite (PostgreSQL compiled to WebAssembly, running inside the test process).
5. `start.cmd` starts the PostgreSQL container with Docker Desktop for local use.
6. A script copies every table from `app.db` in foreign-key order and checks row counts and money
   totals before the app is switched. The old `app.db` and a tar of the volume stay as the rollback.
7. Merge to `main` only when all tests pass; push or merge only after the owner says so.

## 3. Containers

`compose.yaml` gets two services next to `app`:

| Service | Image | Host port | Volume | Starts |
|---|---|---|---|---|
| `db` | `postgres:17` | `127.0.0.1:5432` | `pgdata` (new, `my-expenses_pgdata`) | always |
| `pgadmin` | `dpage/pgadmin4` | `127.0.0.1:5050` | `pgadmin` (new) | only with profile `admin` |
| `tools` | the app's build stage | none | `data` read-only | only with profile `tools`, for one-off scripts |

- `app` waits for `db` to report healthy (`pg_isready`) before it starts.
- The app gets `DATABASE_URL=postgres://myexpenses:${POSTGRES_PASSWORD}@db:5432/myexpenses` from
  `compose.yaml`, built from `POSTGRES_PASSWORD` in `.env`. The password is hex, so it needs no
  escaping in a URL.
- The database is created with the `C.UTF-8` locale of PostgreSQL's built-in provider (my call).
  Text then sorts by code point, exactly as SQLite did, and the same as PGlite in the tests, so a
  list sorted by name comes out in the same order everywhere.
- pgAdmin is in the app's compose file behind a profile (my call), so the laptop does not start it
  unless asked, and the server starts it because its `.env` has `COMPOSE_PROFILES=admin`. A
  `servers.json` in the repo pre-registers the `myexpenses` database (host `db`, user `myexpenses`),
  without any password. The pgAdmin login password is generated on the server into `.env`.
- The `my-expenses_data` volume stays: it keeps the receipt photos (`/data/uploads`) and the old
  `app.db`, untouched, as the rollback.

## 4. Schema

The 18 tables, their names, columns and indexes stay the same. Column types map like this:

| SQLite today | PostgreSQL | Why |
|---|---|---|
| `text` ids, names, notes, JSON settings | `text` | same |
| `integer` money in sen (`*_sen`), `threshold_pct`, `position`, tokens, `cost_micro_usd` | `integer` | values fit in 32 bits (RM 21 million per row) |
| `integer` milliseconds in app tables (`created_at`, `occurred_at`, `expires_at`, `at`...) | `bigint`, read as a JS number | milliseconds do not fit in 32 bits; the app code keeps working with numbers (my call: no change above the database layer) |
| `integer` boolean mode (`success`, `email_verified`, `must_change_password`) | `boolean` | native type |
| `integer` timestamp_ms in Better Auth tables | `timestamp with time zone` | what Better Auth's PostgreSQL schema uses; pgAdmin shows real dates |
| `real` quantity | `double precision` | SQLite `real` is 8 bytes; PostgreSQL `real` would be 4 |
| `unixepoch('subsecond')` default | `now()` | PostgreSQL's own clock |
| partial unique index `role = 'owner'` | the same partial unique index | still refuses a second owner |

One addition: `chat_messages.seq`, a `bigint` identity column. SQLite's hidden `rowid` broke ties
when a question and its answer had the same `created_at`; PostgreSQL has no `rowid`, so `seq` does
that job. The import fills it in the old `rowid` order.

The three SQLite migrations in `drizzle/` are replaced by one fresh PostgreSQL migration
(`0000_...sql`), generated by drizzle-kit from the new schema. Git history keeps the old ones.

## 5. App code

- `src/db/client.ts` opens a `pg` connection pool on first use (so `next build` still needs no
  database) and runs migrations with Drizzle's node-postgres migrator. A missing `DATABASE_URL`
  stops the app with a message that names the setting, never its value.
- `DATABASE_PATH` is removed from `src/lib/env.ts`, `.env.example` and the Dockerfile;
  `DATABASE_URL` takes its place. `UPLOADS_DIR` stays.
- Every query becomes asynchronous: the 45 `.all()`, `.get()` and `.run()` calls become `await`,
  and the 23 `db.transaction` callbacks become `async`. Nearly every exported function in `src/lib`
  is already `async`, so pages and actions barely change.
- Transactions take one PostgreSQL advisory lock first (my call), through a small helper in
  `src/db/transaction.ts`. With SQLite, one write ran at a time, and several checks rely on that:
  the sign-in limit (check the failures, then record the attempt), the AI daily budget (check what
  is used, then reserve), debt payments (check what is left, then record). With PostgreSQL, two
  requests can run side by side; the lock keeps the one-at-a-time behaviour those checks were
  written for. A household app does a handful of writes a minute, so the wait is never noticeable.
- Counts and sums: PostgreSQL returns `bigint` and `numeric` results as strings by default. One
  shared setting turns them into JS numbers in both the live driver and PGlite, so tests see what
  production sees.
- Better Auth's Drizzle adapter switches from `provider: 'sqlite'` to `provider: 'pg'`.
- Queries PostgreSQL is stricter about (a `group by` that misses a selected column, ordering by
  `rowid`) are fixed where the tests show them.

## 6. Tests

- PGlite (`@electric-sql/pglite`, dev dependency) replaces the temp SQLite file. `tests/setup.ts`
  swaps `@/db/client` for a PGlite-backed copy with the same exports, then runs the same migration
  files. Each test worker gets its own in-memory database; no Docker needed.
- `tests/helpers/db.ts` empties tables with one `truncate ... cascade`.
- Tests that call `.all()`, `.get()` or `.run()` directly are rewritten with `await`.
- New tests: the advisory lock serialises two overlapping sign-in attempts; chat order survives
  equal timestamps; the import script (section 8).
- The suite (about 350 tests) must be fully green before merge.

## 7. Local use on the laptop

`start.cmd` runs `docker compose up -d db`, waits until PostgreSQL answers, then starts the app as
before. If Docker Desktop is not running it says so in plain words and stops. `.env` on the laptop
gets `POSTGRES_PASSWORD` and `DATABASE_URL=postgres://myexpenses:...@127.0.0.1:5432/myexpenses`.
The laptop database starts empty; the same import script can copy the laptop's old `data/app.db`
if wanted.

## 8. Copying the data: `scripts/sqlite-to-postgres.ts`

Runs in the `tools` container (Node 26 runs TypeScript directly) against the volume mounted
read-only:

1. Runs the app's migrations, so the tables exist and the app sees them as already applied.
2. Refuses to run if any app table already has rows, so it can never mix or double data.
3. Reads PostgreSQL's catalog for the tables, columns and foreign keys, and copies every table in
   foreign-key order (parents first), inside one transaction. SQLite rows are read in `rowid`
   order. Values are converted by the target column's type: 0/1 to `boolean`, milliseconds to
   `timestamp with time zone`. A SQLite column or table with no place in PostgreSQL stops the copy.
4. Checks, before committing:
   - row count per table, SQLite against PostgreSQL;
   - money totals per table: every `*_sen` and `*_micro_usd` column summed on both sides;
   - every row, value by value, after normalising types.
5. Prints a report (table, rows, totals, OK or MISMATCH). Any mismatch rolls the whole copy back
   and exits with an error, so the app is never switched onto incomplete data.

## 9. pgAdmin over Tailscale

A new script in the server repo, `My_Server_Contabo/ops/pgadmin-tailscale.sh`, adds this site to
Caddy, following `monitoring/install.sh`:

```
contabo.tail56dc92.ts.net:8444 { # tailscale-only
	@outside not remote_ip 100.64.0.0/10 fd7a:115c:a1e0::/48 # tailscale-only
	abort @outside # tailscale-only
	encode zstd gzip # tailscale-only
	reverse_proxy 127.0.0.1:5050 # tailscale-only
} # tailscale-only
```

It edits a `mktemp` candidate, runs `caddy validate`, installs with `install -m 640 -o root -g caddy`
(keeping a dated backup), then `chown caddy:caddy /var/log/caddy/access.log` and
`systemctl reload caddy`, and checks: 200 over Tailscale, nothing from the public IP.

## 10. Cutover on the server

One script, `My_Server_Contabo/ops/myexpenses-postgres-cutover.sh`, run once with sudo. Each step
prints what it did; any failure stops it before the app is switched.

Before the downtime (the site stays up):

1. `git pull` in `/root/my-expenses` (after the owner approves the merge to `main`).
2. Add `POSTGRES_PASSWORD`, `PGADMIN_DEFAULT_PASSWORD` and `COMPOSE_PROFILES=admin` to `.env` if
   missing, generated with `openssl rand -hex`, never printed.
3. Tag the running image `my-expenses-app:sqlite` for the rollback, then build the new images and
   pull `postgres:17` and `dpage/pgadmin4`.

Downtime (about 3 to 5 minutes):

4. `docker compose stop app`.
5. Tar the whole `my-expenses_data` volume to `/root/my-expenses/backups/my-expenses-pre-postgres-<date>.tar.gz`
   (the method of `docs/deploy.md` section 6).
6. Start `db`, wait for healthy.
7. Run the import script; its report is saved next to the tar. A mismatch stops here.
8. `docker compose up -d` (app on PostgreSQL, plus pgAdmin). Wait until the app answers on
   127.0.0.1:3100, then check https://myexpenses.sathes7.duckdns.org returns 200.

After:

9. Run `ops/pgadmin-tailscale.sh`.
10. Add `myexpenses-db=my-expenses-db-1` and `pgadmin=my-expenses-pgadmin-1` to
    `/etc/hermes-ops/apps.conf` (and its copy in `ops/hermes/apps.conf`), so both get status-page tiles.
11. Add "nightly `pg_dump` of myexpenses" to the pending backup list in the server repo.

### Rollback

Use it only in the first hours: anything written to PostgreSQL after the switch is not in `app.db`.

```sh
cd /root/my-expenses
docker compose down                       # never with -v
git checkout 0381bf8                      # last SQLite commit
docker tag my-expenses-app:sqlite my-expenses-app:latest
docker compose up -d --no-build app
```

`app.db` was only ever read by the import, so the app comes back exactly as it was. If the volume
itself were damaged, restore the tar with `docs/deploy.md` section 6.

## 11. Docs

- `docs/deploy.md`: PostgreSQL in the steps, backup with `pg_dump` next to the uploads tar, the
  "owner locked out" command rewritten for `psql`, pgAdmin access.
- `README.md` and `.env.example`: the new settings.

## 12. Risks

| Risk | Guard |
|---|---|
| A query behaves differently in PostgreSQL | the full suite runs on real PostgreSQL (PGlite) |
| PGlite and the live server differ | same migrations, same number parsing, same `C.UTF-8` sort order |
| Data lost or changed in the copy | value-by-value check inside the copy's transaction; `app.db` untouched; tar of the volume |
| App reachable with an empty database (anyone could create the owner) | the app is started only after the import has filled the database |
| Two requests now run at the same time | advisory lock in every transaction |
| More memory | PostgreSQL about 100 MB, pgAdmin about 250 MB; the server has 9 GB free |
