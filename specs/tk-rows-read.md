# Count D1 rows read per request and per cron tick in production, with `tk-cfw`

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
