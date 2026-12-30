# Count D1 rows read per request and per cron tick in production, with `tk-cfw`

## Status (ctbk, 2026-12-27)

Implemented; not yet deployed. What differs from the steps below:
- **Pin:** `tk-cfw` at dist `5e70c89` (tk `1ee602f`), the commit every tk package in ctbk uses (first `c34f433`, then `9a03fd0`; nothing in `tk-cfw` changed between them).
- **Tick budgets** (`TICK_BUDGET` in `index.ts`): 10k for an ordinary minute, about 3× the 2,830 rows `cron_ops.test.ts` pins. 300k for minute 0: the test pins 26,561, but its seed has 21k `pyramid_shards` rows against production's 91,278, so production's minute 0 reads ~95k. Both tests now assert their exact total and that it's under budget.
- **Request budgets:** `/api/registry` (registration, row-group index fills, manifest compaction, prunes, drops) is `Infinity`. Every other route gets the 50k default until a day of logs says otherwise.
- **`shard_index.ts` (new):** `avail_geo.ts` and `rides_v1.ts` each kept a `CachedShardIndex` built once per isolate around the first request's D1 binding. Under the meter, every later request's per-request `listShards` (and the watermark refreshes) would have been counted against that first request, and its own meter would have missed them. `shardIndex(db)` keeps the 60s watermark cache, with in-flight dedupe, across requests, but runs each query on the calling request's binding. `shard_index.test.ts` checks the attribution.
- **`cron_ops.test.ts`:** `RowsRead` replaces `countingD1`. The measured ticks had no `<batch>` rows, so the snapshots didn't change.
- **Workers Logs:** `[observability] enabled = true`, with `invocation_logs = false`. That keeps `console` lines, the over-budget ones included, without a log event per public API request.

**Done 2026-12-30.** Deployed, `X-D1-Rows-Read` checked on the public routes, and two days of Workers Logs read (below). What they show is tracked in the specs named there.

**Checked 2026-12-29** (`scripts/cf-usage.py rows-read` / `d1-minutes` / `d1-queries`):
- **Deployed** 12-28 01:57 UTC (the `gbfs.yml` run for `61ad4798`).
- **`X-D1-Rows-Read`** is on every route tried (on `ctbk-gbfs-api.hccs-ctbk.workers.dev`; `ctbk.dev/api/*` is the site's HTML). Uncached: `/api/rides` 1.5k–8.2k, `/api/rides/cells` 325, `/api/avail-v3` 0.9k–10k, `/api/tl` / `/api/totals` / `/api/health` / `/api/coverage` 0. Cache hits read 0.
- **Workers Logs** (checked 2026-12-30, after `CF_TOKEN` ("ctbk m3 deploy") gained Workers Observability Read + Observability Read; `scripts/cf-usage.py logs -f -s -2d`): 61 requests over the 50k budget in two days, all `/api/avail-v3`, 67k–160k rows each (median 103k). 46 are led by the `pyramid_shards` listing (36 `avail-v6` windows over 120 days, 9 shorter, 1 `/cells`): `avail-v6`'s inventory holds ~90k rows because its min-cover GC has been off since 2026-07-28, and pyrmts-cfw's range filter bounds only `period_end`. Fixes: the proxy-backed avail-v6 GC (`specs/gc-legacy-pyramids.md`) and pyrmts `specs/bounded-list-shards.md`. The other 15 are `smg-v1` 1-year "By day and time" grids (5-minute bins, ~160k row-group index rows), fixed by `e6615914`'s span-scaled slots (hourly beyond 15 weeks).
- **Per-minute D1 rows read since 12-28 02:00**, an upper bound on the tick plus that minute's requests: minute 0 p50 97k, max 162k (budget 300k); other minutes p50 2,873 (the test pins 2,830), p95 4.2k, but 92 minutes over 10k. Their heavy statements are request-path, chiefly `pyramid_shards WHERE pyramid=? AND period_end>? AND period_start<?` at up to ~36k rows a call (12-28 20:15–20:55: 2,881 calls, 3.6M rows, in 5-minute bursts like an automated client; 12-29 18:00–18:22: 54 calls, 1.95M rows). Those are the likeliest over-budget lines.

**Update from the tk session, 2026-12-27:** the pin below is now `f61e2c3`, the newest `dist`. Pin every tk package at that one commit. `tk-cfw` is unchanged from `e66c310`.

From the tk session, 2026-12-27.

## Context

`specs/cron-r2-d1-ops.md` cut `ctbk-gbfs`'s D1 reads from ~124M a day to an expected ~9M. `gbfs/api/src/cron_ops.test.ts` pins the rows each tick reads, through its own `countingD1` wrapper. That test catches regressions in what it models. Nothing in production would notice a new query, or an old one whose plan changes, reading far more than it should. That's how December's bill happened in crashes.

tk now has a shared meter for this, [`tk-cfw`'s `rows-read`][readme], lifted from crashes:

- `meterRowsRead(fetch, { bindings, budget })`: every response carries `X-D1-Rows-Read`, and a request over its budget is logged as one line of JSON, with each query's SQL and count;
- `meterCronRowsRead(scheduled, { bindings, budget })`: the same for a cron run. Its `budget` gets the controller, so minute 0 can have its own;
- work deferred with `ctx.waitUntil` counts toward the budget: the check waits for it. That matters here, because the hourly inventory runs in `ctx.waitUntil`;
- `RowsRead` itself, for tests: `const rows = new RowsRead(); const db = rows.wrap(raw)`, then `rows.total` and `rows.queries` (`{ sql, rows_read }`). Unlike `countingD1`, `batch()` entries carry each statement's own SQL rather than `<batch>`.

## Steps

1. In `gbfs/api/`:
   ```bash
   pnpm add "https://github.com/hudcostreets/tk#f61e2c36805da86604c382e7e1805ce69ff23e44&path:/js/packages/tk-cfw"
   ```
   `e66c310` is the newest `dist` (2026-12-27). Today's UI adoption specs for `www/` (`specs/tk-tooltip.md` etc.) pin `567bcac`. Pinning every tk package at the same commit is simplest, and `e66c310` changes only `tk-cfw` since `567bcac`.
2. In `gbfs/api/src/index.ts`, turn the default export's two methods into named functions (`fetchHandler`, `scheduledHandler`, unchanged inside) and wrap them:
   ```ts
   import { meterCronRowsRead, meterRowsRead } from 'tk-cfw';

   /** Rows a minute's tick may read. Minute 0 adds the hourly inventory and `pyramidCover` (~90k); other minutes read ~5k
    *  (`stations` `MAX(updated_at)`, `rg_manifest`; `specs/cron-r2-d1-ops.md`). About 3× each, so only a real change logs. */
   const TICK_BUDGET = { hourly: 300_000, minutely: 15_000 };

   export default {
   	fetch: meterRowsRead(fetchHandler, { bindings: ['DB'], budget: requestBudget }),
   	scheduled: meterCronRowsRead(scheduledHandler, {
   		bindings: ['DB'],
   		budget: ({ scheduledTime }) => (shouldRefreshHealthInventory(scheduledTime) ? TICK_BUDGET.hourly : TICK_BUDGET.minutely),
   	}),
   } satisfies ExportedHandler<Env>;
   ```
   Set the two tick numbers from `cron_ops.test.ts`'s pinned totals at 16:00 and 16:23, about 3× each; the ones above are estimates from the spec's daily figures. `requestBudget(url)`: the default 50k for public routes. The admin and maintenance routes (manifest status, prune, drop, compact, backfill, and the registry ops) scan by design, so give them `Infinity` or a budget of their own.
3. **`cron_ops.test.ts`:** replace `countingD1` with `RowsRead`.
   - `const { db, calls } = countingD1(raw)` → `const rows = new RowsRead(); const db = rows.wrap(raw)`;
   - `calls` → `rows.queries`, whose field is `rows_read` (not `rowsRead`). `norm(sql)` stays, in `rowsBySql`;
   - `calls.length = 0` before the measured tick → run the warm-up ticks on one wrapper and the measured tick on a fresh `new RowsRead().wrap(raw)`.

   Re-pin the per-SQL table where it had `<batch>`: those rows now carry each statement's SQL. The test calls `worker.scheduled(…)`, which now goes through `meterCronRowsRead` as well. Each wrapper counts each query once, so the test's totals don't change. The meter's `console.warn` is already silenced there. Add one assertion that a measured tick stays under its `TICK_BUDGET`: a test that fails when the budget is about to log.
4. **Workers Logs:** check that `gbfs/api/wrangler.toml` has `[observability] enabled = true` for production, so the over-budget lines are kept (crashes' `api/wrangler.toml` has it). Add it if not.
5. Type check, test, and deploy with `gbfs/deploy.sh`. Then look at a day of logs. Expect no `d1 rows read over budget` lines; any that appear name the query. `curl -sI` on a public route shows `X-D1-Rows-Read`.

## Acceptance criteria

- `fetch` and `scheduled` are metered. `countingD1` is gone from `cron_ops.test.ts`, which also asserts each measured tick is under budget.
- A day in production with no over-budget log lines, or the cause of each one found and noted here.
- This spec moved to `specs/done/`.

[readme]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-cfw#rows-read
