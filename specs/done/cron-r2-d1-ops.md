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

## Status (2026-12-24, ctbk session)

### Corrections to the context

- **LIST sources.** The api cron made ~9 LISTs a minute (feed health and h1), plus ~160 at minute 0 for the hourly inventory. Most of the ~34-a-minute average is the `avail-v6` cascade Lambda: each 5-minute tick LISTs all of `avail-v6/` (~102k keys, ~102 pages, ~29k a day). Only ~376 of those keys are the current cover; the rest are superseded tiles that the GC, off since the 2026-07-28 D1 split, would have deleted.
- **Per-object R2 analytics are sampled** (`r2OperationsAdaptiveGroups`): per-minute rows carry weights of 1–21, so an hour's per-key counts are rough. `gbfs/alerts/heartbeat.json` showed "89 PUTs an hour" against 60 real writes. The test's pinned counts are the exact figures.
- **`reconcileRegistry` read ~87k rows a minute in total**, 21.7k per pyramid per run, 4 runs a minute (870M of the 937M rows read over 7 days).

### Done (local commits, not yet deployed)

1. **Per-tick test** (`gbfs/api/src/cron_ops.test.ts`): a scheduled tick at 16:23 and at 16:00 against a counting R2 fake and Miniflare's D1 (real `rows_read`, no `ANALYZE`, like prod), pinning operations by key shape and rows by SQL.
5. **`reconcileRegistry`**: it looks up only the expected slots by primary key (a `json_each` `CROSS JOIN`; a plain `JOIN` scans the pyramid per slot on D1's statistics-free planner). Every pyramid's whole cover is checked at minute 0. On other minutes, only `avail-v6` tiles whose periods ended in the last hour, with no grace: the Lambda has no D1 client, so this cron is `avail-v6`'s only registrar.
   - Rows read: 21,250 → 26 a minute (2,520 at minute 0).
   - HEADs: 51 a minute → 0 (55 at minute 0).
2. **Feed-health LISTs**: each snapshot carries a record of which feed minutes and h1 shards exist (`health_carry.ts`), and the next one HEADs only the minutes from the last 5 it hasn't seen. Keys land within 101 s of their minute (4,239 keys on 2026-12-23). The hourly inventory's listing is merged in, so later arrivals are counted within the hour. LISTs: 9 a minute → 0.
   - **Minute PUTs.** The drift series now lives only in the snapshot (no `feed-drift.json`). Today's coverage and history docs are checkpointed hourly; a finished day's are written once, at rollover. The quiet alerts heartbeat is written every 5 minutes (the watchdog alerts at 15). PUTs: 6 a minute → 1.
3. **`poller-v11`**: the `v11-obs/<src>/` sightings and `v11-heartbeat/` traces are gone (nothing read them; ~4.3k PUTs a day). Each sighting is still logged. The HEAD before saving each new LU is made only by a cold isolate (~1.4k 404s a day).
   - `gbfs/heartbeat/` stays: `/api/health`'s gap classifier and `ctbk/gbfs_empty.py` read it.

### Expected per day after deploy

| | before | after this deploy | after pyrmts tick discovery |
|---|---|---|---|
| R2 LIST | ~49k | ~36k | ~7k |
| R2 PUT | ~27.5k | ~16k | ~16k |
| **Class A** | **~77k** | **~52k** | **~23k** (target <30k) |
| HEAD 404s | ~75k | ~7k | ~7k |
| D1 rows read | ~124M | ~9M | ~9M |

- **HEAD 404s (~7k).** The `avail-v6` tip, about 2 tiles a minute that the cascade hasn't written yet, contributes ~2.9k. The feed minute that just ended, which lands a median 62 s in, contributes ~2.9k. Missing feed minutes contribute ~0.4k (the primary misses ~80 a day), and the hourly `smg-v1` / rides candidates ~0.9k. Getting under 5k would mean delaying fresh data for the 5-minute `feed-stale` critical alert, or tying the reconcile to the cascade's schedule. These are Class B, so they cost about $0.08 a month.
- **D1 (~9M)**: what's left is mostly `stations` `MAX(updated_at)` (~4M), `rg_manifest` (~2.4M) and the hourly `pyramidCover` (~2.1M).

### Measured (2026-12-29): closed

Per UTC day, bucket `ctbk` and D1 `ctbk-gbfs` (`scripts/cf-usage.py r2-daily` / `d1-daily`). The cron cuts deployed 12-24 22:30 UTC and pyrmts' tick discovery 12-25 02:13 UTC, so 12-25 is the first full day after both; their effects can't be told apart by day.

| | before (12-20 – 12-24) | after (12-25 – 12-29) | expected after both |
|---|---|---|---|
| Class A | 75k – 81k | 22k – 27k | ~23k (target <30k) |
| LIST | 49k – 54k | 7.5k – 9.9k | ~7k |
| PUT | ~27k | 15k – 18k | ~16k |
| HEAD 404s | 69k – 72k | 10.2k – 11.0k | ~7k (target <5k) |
| D1 rows read | 134M – 156M | 11M – 19M (40M on 12-27) | ~9M (target <20M) |

- **HEAD 404s, an accepted miss:** about 6.5k of the ~10.5k a day are `avail-v6/*` tiles that windowed discovery HEADs before the cascade builds them. They're Class B, well inside the free 10M a month.
- **12-27's 40M D1 rows:** ~25M were row-group index lookups (`pyramid_rg_files` ⋈ `pyramid_row_groups`, ~4.6k–8k rows a call), new with `59d544d4`; the rest was that index's backfill. Other days are 11M–19M.
- **Tick discovery ([`pyrmts-bump-pyarrow-range.md`](pyrmts-bump-pyarrow-range.md)):** the Lambda's p50 tick fell from 31.3 s to 3.7 s; p95 stays ~40 s because the hourly :04 tick still lists everything.

The GC item below moved to [`gc-legacy-pyramids.md`](../gc-legacy-pyramids.md); the pyrmts tick discovery shipped.

### Remaining

- **The cascade Lambda's per-tick LIST (~29k Class A a day).** This needs pyrmts: `run_extension_fill` should discover each tick's gaps from a trailing window and run the full-prefix fsck hourly or daily. Spec: `~/c/pyrmts/specs/tick-discovery-without-full-list.md`. It would also cut the Lambda's p50 tick from ~30 s to a few seconds, ~85% of its GB-s (1.23M GB-s over 14 days at 10 GB). Memory stays at 10 GB: peak use is 8.3 GB (p99 5.4 GB) on heavy-fill ticks.
- **GC through the worker binding.** `D1GcRegistry` reads and deletes over D1 REST, the path that diverged on 2026-07-28. A proxy-backed `GcRegistry` (`rows` / `delete_keys` ops on the api's registry proxy) would make re-enabling GC safe. It would delete ~100k superseded `avail-v6` tiles, which needs sign-off.
- **Measure** for three days after deploy (Class A, HEAD 404s, D1 rows), then move this spec to `specs/done/`.
