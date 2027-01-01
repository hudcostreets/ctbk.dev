# Incremental row-group index writes

## Why

Every fill of the row-group index deletes a key's `pyramid_row_groups` and `pyramid_rg_fences` rows and inserts them all again (pyrmts-cfw `D1RowGroupIndex.fillStatements`). A first-time fill pays only the inserts, since the deletes match nothing. A re-fill pays twice for every row, even when nothing changed:

- Dec 31's fence refill of 312 unchanged avail-v6 tiles wrote 5.65M rows: 1.93M deletes and 2.15M re-inserts of `pyramid_row_groups`, all identical to what was there, plus the 1.56M fences that were the point. The Dec 27 smg-v1 re-index (0.8M) and Dec 30 fill (4.0M) were the same shape.
- D1 charges $1 per million rows written past 50M a month, account-wide (`reference_d1_write_costs`).

Ryan: "In general I want inc-updates to D1s, and we have pattern(s) for that in use across projects."

## Design: an exact diff against the index's current state, done in SQL inside the fill's batch

The two HCCS patterns keep a copy of D1's prior state outside it. crashes (`specs/done/d1-import-incremental.md` there) diffs a dvx-tracked SQLite file against the previous one. odo (`specs/hub-mirror-load.md` there) keeps a local SQLite mirror matched by stable keys. Both writers are laptop or CI jobs bulk-loading through `wrangler`, for which reading D1 back is slow and costly.

Here every write goes through the api worker's D1 binding, one key per batch: the writers' `rgi_put`, the serving path's lazy fill, and `ctbk gbfs rgi fill` / `backfill` (`rgi_fill`). So the prior state is one primary-key range away, and the diff can be done by SQLite in the same batch that writes. That keeps what the two patterns share: rows are matched by stable keys and compared exactly, and statements are idempotent upserts and deletes by key. What this setting adds is one transaction: no separate read, no race with another fill of the same key, and no mirror to keep in step. Reading a row back costs 1/1000 of writing one.

Stable keys and what can change:
- `pyramid_row_groups (scope, key, rg)`: `row_start`, `num_rows`, `stats`, `chunks`. With the same etag, only `stats` can change (a `statsCols` change). A new etag can change any of them.
- `pyramid_rg_fences (scope, key, etag, col, lo, rg)`: every column is in the key. Fences are a function of the file's bytes (its etag), the column, and the fence definition. With the same etag, only the set of fenced columns can change. A new etag changes every row's key.
- `pyramid_rg_files (scope, key)`: `etag`, `size`, `schema_fp`, `n_rgs`, `filled_at`.

Statements, replacing today's delete-all and insert-all (the pyrmts spec has the details):
- Row groups: an upsert per chunk whose `DO UPDATE` runs only where a column differs, plus `DELETE … WHERE rg >= n_rgs` for a file that lost row groups.
- Fences: delete the key's fences of other etags, of columns no longer fenced, and of row groups past n_rgs, then `INSERT OR IGNORE` each chunk. A change to the fence definition must force a rewrite, e.g. through a version that the delete also matches on.
- Files row: an upsert that writes only when `etag`, `size`, `schema_fp` or `n_rgs` differ. `filled_at` then means the last fill that changed the index.
- `put` returns rows written, from the batch results' meta.

Rows a re-fill writes (file with n row groups and n fences; before counts deletes and inserts):

| re-fill | before | after |
|---|---|---|
| identical (same etag, same config) | 4n + 2 | 0 |
| fences added to an indexed file (Dec 31) | 3n + 2 | n |
| `statsCols` changed | 4n + 2 | n |
| new etag, k row groups changed | 4n + 2 | k + 2n + 1 |

A prototype of these statements on SQLite (`gbfs/api/tmp/diff-proto.mjs`) gave exactly the after column on the 12-row-group fixture: 0, 12, 12 and 27, plus 25 for a rewrite that lost its last 4 row groups. Each left the index identical to a fresh fill's, and replaying a fill wrote nothing.

The new-etag row keeps rewriting every fence, because `etag` is in the fence key. Moving it out needs D1 DDL and buys little: a rewritten file's row-group boundaries usually shift, so most fences would change anyway. It's out of scope.

## Who does what

- **pyrmts** (`~/c/pyrmts/specs/d1-rg-index-diff-put.md`): the statements in `D1RowGroupIndex.fillStatements` / `put`, rows written as `put`'s result, a diff count for dry runs, and pyrmts' own tests. The same treatment goes for the Python `fill_statements` if a D1 writer uses it; ctbk doesn't, since all its fills go through the worker.
- **ctbk**:
  - Bump the pyrmts pin in `gbfs/api`.
  - `fillRgIndexKey` / `putRgIndexFill` (`gbfs/api/src/rg_index.ts`) return rows written. `rgi_fill` / `rgi_put` log it, and `ctbk gbfs rgi fill` prints it per key, with a total.
  - Add `rgi fill -n` (rows each key would write, nothing written) once pyrmts exposes the count. It's the estimate to show Ryan before a backfill.
  - Tests (done): `gbfs/api/src/rg_index.test.ts` "rows a fill writes" counts writes through the `node:sqlite` stand-in (`total_changes()`), and checks each re-fill leaves the index a fresh fill would. Cases: a first fill, an identical re-fill, a re-fill that adds fences, fewer stats columns, a rewrite with 2 row groups changed, and a rewrite that lost 4 row groups. They assert today's counts (26, 50, 38, 50, 50, 42); the pin bump changes them to the after column (26, 0, 12, 12, 27, 25).

## Writers

The engine (`ctbk_engine_src:rgi_sink`) and the tick Lambda (`ctbk/pyramid_cascade/rgi.py`) send full fills to `rgi_put`, i.e. `D1RowGroupIndex.put`. A shard written for the first time is already minimal: n row groups + n fences + 1 files row, and its deletes match nothing. Only a rewrite of an already-indexed key (a rebuild or repair) pays the full 4n + 2. Both writers get the diff with the pin bump and no code of their own.

## Constraints

- No D1 DDL.
- No backfill or other prod run without Ryan's OK. Deploying the api is a push to main, which also goes to Ryan first.
