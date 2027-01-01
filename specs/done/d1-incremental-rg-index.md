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

Statements, replacing the delete-all and insert-all (as built in pyrmts `0c01a61`, `~/c/pyrmts/specs/done/d1-rg-index-diff-put.md`):
- Row groups: an upsert per chunk whose `DO UPDATE` runs only where a column differs, plus `DELETE … WHERE rg >= n_rgs` for a file that lost row groups.
- Fences: delete the key's fences of other etags, of columns no longer fenced, and of row groups past n_rgs. Then, per chunk, delete this etag's fences whose `(col, rg)` is in the chunk but whose `lo` differs, and `INSERT OR IGNORE` the chunk. So a changed fence definition rewrites only the fences it changes, with no version column.
- Files row: an upsert that writes only when `etag`, `size`, `schema_fp` or `n_rgs` differ. `filled_at` now means when the index first held this version of the file; a fences-only or `statsCols` refill leaves it alone.
- `put` returns rows written per table (`FillWrites`: `files`, `schemas`, `rowGroups`, `fences`), from each result's `meta.rows_written`, else `meta.changes`. `diffCounts(fill)` returns the same without writing.
- An identical refill reads about 17 rows per row group with 2 fenced columns: linear in n, at 1/1000 the price of a write.

Rows a re-fill writes (file with n row groups and n fences; before counts deletes and inserts):

| re-fill | before | after |
|---|---|---|
| identical (same etag, same config) | 4n + 2 | 0 |
| fences added to an indexed file (Dec 31) | 3n + 2 | n |
| `statsCols` changed | 4n + 2 | n |
| new etag, k row groups changed | 4n + 2 | k + 2n + 1 |

On the 12-row-group fixture the tests measure exactly the after column: 0, 12, 12 and 27, plus 25 for a rewrite that lost its last 4 row groups. Each re-fill leaves the index identical to a fresh fill's, and a replay writes nothing. Under the new statements, Dec 31's refill would have written 1.56M rows instead of 5.65M.

The new-etag row keeps rewriting every fence, because `etag` is in the fence key. Moving it out needs D1 DDL and buys little: a rewritten file's row-group boundaries usually shift, so most fences would change anyway. It's out of scope.

## As built

- **pyrmts** `0c01a61` (JS dist `78f4bfe`): the statements above in `D1RowGroupIndex.fillStatements` / `put`, `FillWrites`, `diffCounts`, and the Python `fill_statements` kept in step through shared goldens (ctbk doesn't use the Python path).
- **ctbk**:
  - Pins: `gbfs/api` on dist `78f4bfe`; `pyproject.toml` / `uv.lock` and the engine Dockerfile on `0c01a61`, kept paired (the writers need no new image: their fills go through the api's `put`).
  - `gbfs/api/src/rg_index.ts`: `CountingRgIndex` subclasses `D1RowGroupIndex` to keep the rows its `put` wrote. With `dryRun`, `put` calls `diffCounts` and `drop` does nothing. `fillRgIndexKey` returns `writes` (null when the shard is under the fill floor); `putRgIndexFill` returns them too.
  - Registry ops: `rgi_fill` and `rgi_put` return and log `writes`. New op `rgi_diff` returns what `rgi_fill` would write, writing nothing. It's an op rather than a flag, so a worker that predates it refuses it (`unknown op`) instead of filling.
  - `ctbk gbfs rgi fill [-n]` prints each key's rows written (or to write, with `-n`) per table, then the total and its price at $1/M.
  - Tests:
    - `gbfs/api/src/rg_index.test.ts` "rows a fill writes" counts writes through the `node:sqlite` stand-in, whose batch reports each statement's `changes` as D1's meta does. It checks `put`'s per-table counts add up to `total_changes()`, and that each re-fill leaves the index a fresh fill would. Cases: first fill 26, identical 0, adding fences 12, fewer stats columns 12, rewrite with 2 row groups changed 27, rewrite losing 4 row groups 25. Before the pin bump the same tests measured 26, 50, 38, 50, 50, 42.
    - An `rgi_diff` test: a diff writes nothing, and a gone shard's entries stay.
    - `ctbk/tests/test_gbfs_rgi_fill.py` covers the CLI's output for `fill` and `fill -n`.

## Writers

The engine (`ctbk_engine_src:rgi_sink`) and the tick Lambda (`ctbk/pyramid_cascade/rgi.py`) send full fills to `rgi_put`, i.e. `D1RowGroupIndex.put`. A shard written for the first time is already minimal: n row groups + n fences + 1 files row, and its deletes match nothing. Only a rewrite of an already-indexed key (a rebuild or repair) pays the full 4n + 2. Both writers get the diff with the pin bump and no code of their own.

## Constraints

- No D1 DDL.
- No backfill or other prod run without Ryan's OK. Deploying the api is a push to main, which also goes to Ryan first.
