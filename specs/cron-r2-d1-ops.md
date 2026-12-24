# Fewer R2 operations and D1 rows read per cron tick

From the tk session (`~/c/hccs/tk`), 2026-12-23, while tracing HCCS's Cloudflare bill. The measurements are in `~/c/hccs/tk/tmp/cf-spend/`: `r2-ops-ctbk-daily-summary.txt`, `ctbk-r2-*.txt` and `ctbk-gbfs-insights-7d.json`. The GraphQL queries that produced them are in `scripts/`. Code references are to `h/main`.

## Context

The `ctbk` bucket is most of the account's R2 bill for Nov 24–Dec 23:
- **Storage:** $11.85. That's the 818 GB of data; this spec doesn't touch it.
- **Class A:** $9.00. 1M a month are free, then $4.50 per million. The billing graph's "spikes" are each million crossed.
- **Class B:** $2.88. 10M a month are free, then $0.36 per million.

**Class A** runs steady at 70–80k a day, about 2.2M a month. On Dec 22 that was 49,031 LISTs and 27,472 PUTs.
- **LISTs, about 34 a minute.** They come from the api worker's every-minute cron (`gbfs/api/src/index.ts` `scheduled`, from line 2017). `computeAndStoreHealthSnapshot` → `getHealthSnapshot` (`health.ts`) runs these every minute:
  - `getFeedHealth`;
  - `getHourlyCompactionHealth`, two LISTs (`health.ts:444`);
  - `getTripdataHealth`, a paginated LIST (`health.ts:666`);
  - `runAlerts`.
  The hourly inventory (`shouldRefreshHealthInventory`) is already limited to minute 0, but the narrow minute-by-minute checks still list prefixes.
- **PUTs, about 19 a minute.** Some are the data itself. Others are probes and heartbeats:
  - `gbfs/poller-v11` writes `gbfs/probe/v11-alt/…` (`src/index.ts:128`) and `gbfs/probe/v11-heartbeat/…` (`:197`);
  - `gbfs/worker` writes an `ok` object (`src/index.ts:215`).

**Class B:** 17.7M in 30 days.
- The Dec 2–9 surge, up to 2.1M a day, was the gbfs-compact backfill (`3cc56c1d`, `d6afc43e`): a one-off.
- About 70k a day are HEADs that return 404: cron probes for objects that don't exist (yet).

**D1:** `ctbk-gbfs` read 3.68B rows in 30 days, from 1.27M queries.
- Most of it is `reconcileRegistry` (`index.ts:1200`), every minute. For each pyramid it runs `SELECT tier, shard_dur, period_start FROM pyramid_shards WHERE pyramid = ?`, reading about 21.7k rows a run. Its comment says the candidate set is tiny (rolling tip gaps and stranded rows), but the query reads every registered shard.
- That's within the included 25B rows a month, but the 25B is shared by every D1 database on the account. This month crashes used it up by Dec 8, after which every row is billed.

Expected saving: about $6–9 a month in R2 Class A, plus ctbk's share of the D1 allowance.

## Requirements

1. **Count operations per tick, in a test.**
   - Run one `scheduled` tick, at minute 0 and at another minute, against counting fakes of the R2 and D1 bindings.
   - Assert the exact number of `list`, `put`, `head` and `get` calls, and the D1 rows read.
   - Do this first, so each cut below changes a number in a test, and a regression fails CI.
2. **No prefix LISTs in the minute-by-minute checks.**
   - Check exact keys that are known in advance, such as the current hour's expected shard, with HEAD or GET.
   - Or move the check to the hourly inventory, if minute-level freshness isn't needed for alerts.
   - If a LIST is needed, cache its result in the snapshot and refresh it hourly.
3. **Probe and heartbeat PUTs.**
   - Retire the v11 probe (`gbfs/probe/v11-alt/…`) and its heartbeat if nothing reads them any more.
   - Otherwise write heartbeats only on state change, or hourly. Leave the data writes alone.
4. **HEAD 404s.**
   - Find the probes that miss about 70k times a day: the per-tick test will show which.
   - Check against what D1's registry already knows, or back off after a miss, rather than HEADing every minute.
5. **`reconcileRegistry`.**
   - Read only the candidate rows, e.g. add `AND period_start >= ?` for the rolling tip, with an index on `(pyramid, period_start)`.
   - Or run it at minute 0 like the inventory, with a full pass daily for stranded rows.
   - Keep the self-healing property the comment at `index.ts:2025` describes.

## Acceptance criteria

- The per-tick test pins the counts, and they drop from today's.
- **R2 Class A for `ctbk`:** under about 30k a day for three days after deploy, which keeps a month under the free 1M. Measure with the `r2OperationsAdaptiveGroups` query in tk's `tmp/cf-spend/scripts/r2-ops-daily.graphql`.
- **HEAD 404s:** under about 5k a day.
- **D1:** `ctbk-gbfs` reads under 20M rows a day (`wrangler d1 insights ctbk-gbfs --timePeriod 1d`). Today it's about 120M.
