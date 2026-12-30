# GC rides<5 + avail<6 (all legacy pyramids + infra)

**Vision (user, 2026-08-15)**: rides-v5 + avail-v6 are the system; everything earlier — pyramids, pollers, builders, serving routes, FE toggles — gets GC'd. No rush; gate on the first fully-auto month (202608, expected early Sept 2026) proving v5's cadence.

## Already done

- rides-v1/v2 (h3): code + 17.5 GB R2 data GC'd 2026-08-15 (`specs/done/h3-gc.md`).
- rides-v3 monthly rebuild: dropped from ci.yml 2026-08-15 (frozen at 202607; `ctbk rides-v3-extend` remains as a manual tool). The v3 'all'-shard merge-patches were the CI runner's OOM-flakiest phase — three validation-run deaths in one afternoon.

- **avail<6 serving + data GC'd 2026-11-21 … 11-23.** `455a45be` dropped `avail` (v3) + `avail-v5` from `PYRAMIDS`, health, alerts, reconcile, `/api/files` and the FE flag (`?pyramid=avail|avail-v5` → 400). The v5 EventBridge tick was disabled 11-22 and, after a clean ~1-day soak (no alerts, avail-v6 min-cover complete), deleted via a targeted `pulumi up` (rule, target, invoke permission; `TICKS` now has only v6). R2 `avail-v5/` (84,558 keys, 167 GB) and `avail-v3/` (25,451 keys, 108 GB) were deleted. D1 dropped the `pyramid_shards` rows for `avail`, `avail-v4` and `avail-v5` (106,587 rows) plus 154 `avail` watermarks, via the new registry-proxy `drop` op (`ctbk gbfs d1 drop`; it refuses watched pyramids). The Lambda `ctbk-avail-cascade-v5` stays: it is config-driven and serves the v6 tick.
- **v3 code GC'd 2026-12-29 (Python/Lambda side).** Removed: `ctbk/avail_v3.py` (its live importers, `station_luc.py` and `avail_loader_replay.py`, take `R2_BUCKET` / `r2_client` / `r2_head` from `pyramid_cascade/lite.py`); `ctbk gbfs cascade tick|gc`, `ctbk gbfs parity`, `ctbk gbfs lambda rebuild` + `pyramid_cascade/rebuild.py`; `lambda_exec`'s LUC chain mode (a config must declare `chains: vocab`, else it is refused); `deploy-image.py`'s v3 `FUNC` / `REBUILD_FUNC` path, so it builds and deploys only the v6 tick function and bakes only `avail-v6.yaml` + `station-vocab.json`; `configs/pyramids/{avail,avail-v4,avail-v5}.yaml`; and the unreferenced v3-era scripts (`scripts/avail-v3-*`, `cascade-orig-parallel.py`, `concordance.py`, `recovery-cascade.sh`, `reduce-from-staging.py`, `reregister-avail-v3-r2.py`, `pyramid-status.py`, `cover-bench.py`, `dump-region-covers.mjs`). The handler's `default_config` and the CLI defaults that named those configs are now `avail-v6` (`engine wipe -C` has no default). The tick's EventBridge input names `avail-v6` explicitly and the function has no config env var, so the old `avail` default only ever applied to a config-less manual invoke. Not yet done: the TS side (`gbfs/cascade/src/avail3`, the CFW's `/avail3` endpoints), and the next tick-image build, which ships these changes to `ctbk-avail-cascade-v5`.

## rides-v3 GC (after 202608 auto-month is green)

- `ctbk/rides.py` wholesale (v3 is its only remaining variant) + `rides-v3-extend`, `rides-v1-build` CLI regs, `import ctbk` wiring, `s2cell`/`pyrmts` deps it alone pulls.
- Worker: `serveRidesV3*`, `VARIANTS`, the parquet-path serve stack in `rides.ts` that v5's inventory-driven path doesn't share; route regex → `rides-v5` only.
- FE: `Pyramid` type → `'v5'` only; drop the toggle + `useRegionCovers`'s v3 branch (v5 still uses the covers — rename).
- Data: `rides-v3/` R2 prefix (`ctbk gbfs r2 rm -p`); ~size TBD at GC time. No D1 rows (predates registry).
- Acceptance tooling that references v3 (`rides-v5-accept` compares v5 vs v3): retire or repoint at normalized-source ground truth only.

## avail<6 GC (scope TBD, bigger)

**Phase 0 done 2026-08-28**: `ctbk-avail-cascade-hourly` (the avail-v3 EventBridge rule, `cron(1/5 * * * ? *)` despite the name) **disabled**. v5/v6 are unaffected: the three ticks are independent staggered rules on a shared image, not a shared schedule. Reversible with `aws events enable-rule --name ctbk-avail-cascade-hourly`.

**Phase 0 follow-up 2026-08-29**: the retirement is now *declared* rather than merely absent. `ensure_schedule` takes `enabled: bool | None = None` — `None` reads the rule's live state through `describe_rule` and preserves it (a new rule defaults to enabled), so `put_rule` can no longer resurrect something disabled out of band; the v3 call is back with `enabled=False`. Deleting the call, as phase 0 did, left "v3 is off" living only in account state plus a comment.

Also removed: `gbfs/lambda/deploy.py`, the pre-image zip deployer. It declared the same three functions as `deploy-image.py` but predated the v6 tick, forced `State='ENABLED'` on the v3 rule, and carried the constant-`StatementId` bug fixed in its sibling at `5451d708`. All three functions have been `PackageType=Image` since the image cutover, so its `update_function_code(ZipFile=…)` could not have targeted them anyway — a second, divergent copy of the resource graph with no path left to run. `specs/avail-v5-stack.md`'s references to it are historical.

Rationale for going first: v6 has been the default since 08-10 and burned in against **v5**, so v5 is the rollback and v3 was two architectures back (the only non-`vocab` pyramid, i.e. pre-frozen-vocab) while still writing shards every 5 minutes. It contributes 22,516 of the 60,410 `pyramid_shards` rows — the single largest block.

Remaining, after a soak:

- Serving: drop `'avail'` from `PYRAMIDS` in `avail_geo.ts`. Note it stays API-reachable via `?pyramid=avail` until then even though the FE never offered it (`FLAGS.availPyramid.options` is `['default', 'avail-v5', 'avail-v6']`), so an external hand-built URL is the only exposure.
- `station-luc.json`'s **`level`** field: its one remaining reader is `gbfs/cascade/src/avail3/luc.ts:71` (building the ancestor chain `[COARSEST_LEVEL, entry.level)`), which dies with v3. It's in no shard — dropping it rewrites no data — and it's **exactly derivable from the `cell` token in the same record** (verified: 0/2,799 stations mismatch a token-decoded level; the FE already derives it via `cellid.level(cellid.fromToken(tok))`). So it can go independently of this GC, and even `luc.ts` could derive it in one line.
- `avail/` (v3) + `avail-v5/` R2 prefixes; `avail-v6/` stays.
- Lambda cascade (`ctbk-avail-cascade`) if v6 no longer uses it; v3 cron writers/tick paths; `ctbk/avail_v3.py` etc. Python/Lambda side done 2026-12-29 (above); `ctbk-avail-cascade` and `ctbk-avail-rebuild` no longer exist on HCCS AWS.
- Worker serve paths for old avail pyramids + FE fallbacks.
- Needs its own inventory pass before touching anything — avail has more moving parts (tick Lambda, loader, D1 hot cache, compaction) and v6 shares some.

## Also to remove (added 2026-12-29)

- **`rg_manifest`**, superseded by the row-group index (`59d544d4`; [`done/rg-manifest.md`](done/rg-manifest.md)). Code removed 2026-12-29: `rg_manifest.ts` (`tl.ts` now does its own `dt`-stats row-group pruning), the `manifest_*` registry ops, `ctbk gbfs manifest`, and the `rg_manifest*` side tables in `ctbk gbfs d1 drop`. Remaining, once that api worker is deployed: `DROP TABLE` the three D1 tables (`rg_manifest`, `rg_manifest_fills`, `rg_manifest_schema`; created by hand, never in `gbfs/d1/schema.sql`, so the `d1-schema` check doesn't see them). Needs sign-off.
- **From [`done/r2-layout.md`](done/r2-layout.md):** the `avail/agg/{h1,d1,mo1}` readers in `gbfs/api/src/totals.ts`, the `gbfs/avail/agg=*` cascade, and whatever data those prefixes hold.
  - **`gbfs/avail/agg=*` cascade: code removed 2026-12-29.** Gone: `gbfs/cascade/` (the `ctbk-gbfs-cascade` Worker, incl. `src/avail3/`), `gbfs/cli/`, `gbfs/grid.yaml`, `gbfs/lib/{cascade,ensureCell,grid,period,store,storeLocal}.ts`, its `gbfs.yml` deploy entry, the `/health` "Legacy cascade" panel and the api's per-cell probe behind it, and the two cascade Workers in `ctbk r2-creds apply`'s secret rotation. `gbfs/lib/{avail-monoid,status-wal}.ts` stay (loader + worker). Remaining, each needs owner approval:
    - Delete the deployed Workers (prod's last `wrangler.toml` cron was `* * * * *`): `wrangler delete --name ctbk-gbfs-cascade` and `wrangler delete --name ctbk-gbfs-cascade-dev` (ctbk's own `CLOUDFLARE_API_TOKEN`).
    - Delete their R2 output, each prefix with its trailing slash: `ctbk gbfs r2 rm -p -n …` to preview, then without `-n`. `gbfs/avail/agg=1m/cons=5m/`, `gbfs/avail/agg=1m/cons=15m/`, `gbfs/avail/agg=1m/cons=1h/`, `gbfs/avail/agg=5m/`, `gbfs/avail/agg=15m/`, `gbfs/avail/agg=1h/`, `gbfs/avail/agg=1d/`. **Keep `gbfs/avail/agg=1m/cons=1m/`**: the loader writes it and the avail-v6 tick reads it. The slash matters: `gbfs/avail/agg=1m` or `gbfs/avail/agg=1` would also match it.
  - **`avail/agg/{h1,d1,mo1}` totals path: code removed 2026-12-29.** Gone: the FE's `?availSrc=totals` flag and what only it used (the `/api/totals` station-availability hook, `useStationAvailabilityRouted`, `useAvailabilityOverview{,V3}`, `OverviewAvailabilityChart`, the chart's `sample_count` tooltip); the api's `kind=availability` arm of `/api/totals` (`executeAvailTotalsQuery`, `resolveAvailTier`, the histogram fold and reducers, `row_group_batches.ts`) and `'avail/'` in the `/api/files` allow-list; the `totals-avail` api-check; the three `avail-agg` steps of `gbfs-compact.yml`; `ctbk/avail_agg.py` with its `ctbk avail-agg-{h1,d1,mo1}` commands (`read_raw_day` moved to `avail_raw_day.py`). `/api/totals?kind=trips` is unchanged, and `gbfs/avail/raw/day/` (the `pending-days` done-marker) is still written, though nothing reads its contents now. The station page's hover prefetch now warms the `/api/avail-v3` query it renders from. Remaining, needs owner approval: delete R2 `avail/agg/` (`ctbk gbfs r2 rm -p -n avail/agg/`, then without `-n`); check `ctbk gbfs r2 ls avail/` first for anything else under `avail/`.

- **Superseded `avail-v6` tiles (~90k)**, which the GC would have deleted but which has been off since the 2026-07-28 D1 split (from [`done/cron-r2-d1-ops.md`](done/cron-r2-d1-ops.md)). The proxy-backed GC registry is built; see the next section. Deleting the tiles needs sign-off.

## Superseded `avail-v6` tiles: GC through the registry proxy (2026-12-30)

**Why.** The station page's cold 1-year availability request spends ~0.9 s of its ~1.4 s listing shards: pyrmts-cfw's `listShards(pyramid, {range})` returns every registered `avail-v6` row (90k rows, 15 MB), ~250× the 354-tile min cover. The min-cover GC that deletes superseded tiles has been off since the 2026-07-28 D1 split, because `D1GcRegistry` reads and deletes over D1 REST, the path that diverged then.

### Built (local commits, not deployed)

- **Worker ops** (`gbfs/api/src/registry_gc.ts`, on `/api/registry`):
  - `gc_rows`: one page (≤ 10k, default 5k) of a pyramid's `pyramid_shards` rows in primary-key order, resuming after the previous page's last slot with a PK seek (pinned by an `EXPLAIN QUERY PLAN` test).
  - `gc_delete`: ≤ 100 rows, each named by its full primary key plus its key; a row is deleted only if its slot still points at that exact key (`missing` otherwise). Per row it refuses a key outside `<prefix><tier>/<shard_dur>/` and any key in the worker's own expected min-cover of [genesis, now) (`TIERS`, `AVAIL_GENESIS`): the GC never deletes cover tiles, so either means the caller planned against another ladder. A test pins `TIERS` to `avail-v6.yaml`'s `shards` + `lambda_shards`.
  - Both serve only `GC_PYRAMIDS` (`avail-v6`); malformed or oversized requests are a 400.
- **`ProxyGcRegistry`** (`ctbk/pyramid_cascade/d1_http.py`): the `pyrmts_ops.gc.GcRegistry` over those ops. `delete_keys` accepts only keys from its last `rows` read, sends every batch, then raises `GcRefused` if the worker refused any row. Requests are retried with backoff (both ops are idempotent).
- **Tick Lambda** (`lambda_exec.build_lambda_app`): `gc_registry` is a `ProxyGcRegistry` when `CTBK_REGISTRY_URL` + `CTBK_REGISTRY_SECRET` are set, else `None` (no sweep; with `GC_ENABLED=1` it logs why). `GC_MAX_DELETES = 1000` per sweep. The `GC_ENABLED` gate is unchanged (`gbfs/lambda/handler.py`), and is `0` in prod.
- **`ctbk gbfs gc plan`** (`ctbk/pyramid_cascade/gc_plan.py`), read-only: runs pyrmts' own `gc_sweep` over a snapshot of the registry and an R2 listing whose deletes only record, sweep after sweep until one deletes nothing (`-n` caps each sweep, as the Lambda does). It then checks what the rule only checks one parent at a time: each closed candidate's period is covered by the union of its tier's rows that stay registered and are on R2. It writes `summary.{txt,json}`, `candidates.tsv`, `kept.tsv`, `unregistered.tsv`, `missing-objects.tsv`, `uncovered.tsv`, `expected-unregistered.tsv`, and its inputs under `snapshot/` (`-s` replans from them). `-r` reads the registry over D1 REST with `GHA_D1_RO_TOKEN` (until `gc_rows` is deployed) and compares its keys with the binding's `existing_keys`.
- **`ctbk gbfs gc run`**: one `gc_sweep` from the laptop through the proxy; a dry run unless `-y`.

**The GC's rule** (`pyrmts_ops/gc.py`, unchanged): eligible = registered − expected min-cover of [genesis, now) − `gbfs/`. A closed eligible row is deleted once it is 15 min past its period end and a registered row of the same tier with a strictly larger `shard_dur` contains its period and HEADs on R2. A row whose period ends after `now` (a mid-period registration) is deleted 15 min after `written_at`, with no parent check. Deletes go R2 object first, then registry row.

### Plan against prod, 2026-12-30T02:17Z

`ctbk gbfs gc plan -C avail-v6 -r`; outputs in this worktree's untracked `tmp/gc-plan/` (`-n 1000` / `-n 5000` runs in `tmp/gc-plan-n{1000,5000}/`).

- **Registry:** 90,414 rows. REST and the binding agree exactly (90,414 keys, none on one side only).
- **R2:** 105,839 objects under `avail-v6/`, 191.96 GB.
- **Expected cover:** 354 tiles, 351 of them registered. The other 3 are the tip tiles whose periods ended at 02:15, not yet built by the 02:19 tick.
- **Candidates: 90,063 rows, 122.10 GB** (64% of the prefix's bytes). **Kept: 351 rows, exactly the registered cover, 65.93 GB.**
- **Unbounded sweeps:** 45,785, then 32,797, then 11,481, then 0. A sweep visits rows in primary-key order, and `shard_dur` sorts as a string (`12h` < `1d` < `1h`), so it often reaches a parent before its child. If it deletes the first parent `covering_parent` finds, the child's HEAD misses (`parent-not-on-storage`) and the child waits for the next sweep.
- **Checks:**
  - No closed candidate's period is left uncovered by the kept rows on R2.
  - There are no future-period candidates.
  - Every registered row has its R2 object.
- **Recent:** 1,699 candidates closed in the last 3 days. Steady state is ~579 tiles superseded a day (~24 an hour).
- **Capped sweeps:** at 1,000 deletions a sweep (the Lambda), the backlog takes 91 hourly sweeps (~4 days); HEADs per sweep are p50 1,000, max 3,785. At 5,000 (`gc run`'s default), it takes 19 sweeps, with up to 16,446 HEADs in one.

| tier | registered | cover | candidates | candidate GB |
|---|---:|---:|---:|---:|
| `1m` | 27,041 | 137 | 26,904 | 24.26 |
| `2m` | 20,903 | 71 | 20,832 | 21.79 |
| `3m` | 13,940 | 37 | 13,903 | 19.61 |
| `5m` | 13,940 | 37 | 13,903 | 15.51 |
| `10m` | 6,981 | 20 | 6,961 | 11.19 |
| `15m` | 3,498 | 12 | 3,486 | 9.33 |
| `30m` | 1,755 | 7 | 1,748 | 6.80 |
| `1h` | 1,172 | 5 | 1,167 | 4.96 |
| `2h` | 590 | 4 | 586 | 3.30 |
| `3h` | 299 | 4 | 295 | 2.37 |
| `6h` | 153 | 4 | 149 | 1.47 |
| `12h` | 79 | 3 | 76 | 0.85 |
| `1d` | 42 | 3 | 39 | 0.48 |
| `3d` | 14 | 3 | 11 | 0.14 |
| `7d` | 7 | 4 | 3 | 0.03 |

By `shard_dur`, most candidates are `10min` (27,800), `30min` (17,400), `1h` (13,938), `15min` (13,904) and `5min` (6,109).

**Unregistered objects: a separate leak, not GC candidates.** The GC only sees registered rows. 15,425 objects under `avail-v6/` have no registry row:
- 15,422 are template-shaped tiles outside the cover (3.93 GB). These are the rebuild scaffolds that `reconcileRegistry` deliberately never registers, and nothing ever deletes them. 14,887 of them are `1m/5min` (3.62 GB), and they grow by 144 a day. `FILL_ALL` builds every `1m/5min` tile, but an odd one (`:05`, `:15`, …) is never in the expected cover: the `10min` tile containing it closes when it does. Most of the others date from the 2026-09-11 cutover.
- 3 are other key shapes.

Collecting them needs a list-driven sweep: template-shaped, unregistered, outside the cover, older than a day, with the period covered by kept rows. `unregistered.tsv` already classifies them. The other fix is to stop building tiles that are never cover. Neither is built.

### Hazards and follow-ups

- **Ordering.** `gc_sweep` deletes each R2 object inline and every registry row in one batch at the end, and has no time budget of its own; it runs after the fill. If the Lambda's 15-min timeout cuts a sweep short, rows are left pointing at deleted objects until the next hourly sweep. Each superseded tile lies inside a registered larger tile of its tier, and among rows covering the same position the read walk picks the largest `shardDur` (`pickBestCovering`), so reads shouldn't pick these rows. `GC_MAX_DELETES = 1000` keeps a sweep to ≲ 4.8k R2 calls even mid-backlog. Proposed for pyrmts: delete in chunks, registry rows first and then their objects, under a time budget. A cut-short sweep would then leave at most one chunk of unregistered objects, which `gc plan` lists.
- **Quadratic `covering_parent`.** It scans the tier's rows for every row. A capped sweep stays bounded (once the budget is spent, no more scans), but an unbounded sweep over the 90k backlog takes hours. `gc_plan.indexed_covering_parent` is a drop-in indexed equivalent; a test checks it returns the same row as the scan. pyrmts should adopt it.
- **D1 cost.** Deleting ~90k rows is ~180k row writes (with the `(pyramid, period_end)` index), ~$0.18. Each sweep reads the pyramid's rows: ~90k at first, ~400 once drained.
- **After the drain:**
  - `listShards` over any window returns at most ~400 rows instead of 90k.
  - `ctbk gbfs rgi prune` drops the row-group index entries of the 69 superseded tiles still indexed (91,419 row-group rows).
  - Repairs are unaffected. `ctbk gbfs invalidate` rebuilds the overlapping min-cover fine→coarse, writing unregistered scaffolds as it goes. The raw WAL under `gbfs/` is the GC's rebuild backstop and is never eligible.

### Enable steps (each needs owner approval)

1. **Deploy the api worker** (`gbfs/deploy.sh`), so prod has `gc_rows` / `gc_delete`. Check with `ctbk gbfs gc plan -C avail-v6` (no `-r`): it reads through `gc_rows` and should match the REST plan.
2. **Drain the backlog from the laptop:** `ctbk gbfs gc run -C avail-v6` (a dry run: reads and HEADs only), then `ctbk gbfs gc run -C avail-v6 -y`, about 19 times at the default `-n 5000` (~5–16k R2 calls each). Then `ctbk gbfs gc plan -C avail-v6` should show only the last hour's candidates, and `ctbk gbfs rgi prune` removes the index rows. Optional: skipping this step lets the Lambda drain it at 1,000 an hour, in ~4 days.
   - **Done 2026-12-30** (02:53–06:28Z, 19 sweeps of 9–17 min). Deleted 90,164 tiles and their registry rows (more than the plan's 90,069, since new tiles were superseded during the drain), with 0 registry misses or refusals. `parent-not-on-storage` skips (up to 11,448 in a sweep) were candidates whose covering parent had been deleted earlier in the same sweep; the next sweep found the grandparent and deleted them. After: 351 registry rows, all in the expected cover (352; 1 unbuilt), 0 candidates, every plan check 0. R2 under `avail-v6/`: 105,853 objects (191.96 GB) → 15,801 (69.89 GB), of which 15,447 (3.93 GB) are the unregistered scaffolds. `rgi prune` dropped 69 keys, 91,419 row-group rows (avail-v6 index: 124 shards → 55).
   - Cold 1-year station request (`cells=s:3617.02`, `bin_budget=1124`): 88,359 D1 rows read → ~2,740, worker ~450 ms, same closed-history records and segments.
3. **Give the tick Lambda a GC registry.** The function has no `CTBK_REGISTRY_URL` / `CTBK_REGISTRY_SECRET`, so its GC registry is `None`. Its env is managed by Pulumi (`infra/aws_hccs.py`, from encrypted stack config), not by `deploy-image.py`: a full `deploy-image.py` run would put the laptop's R2/CF credentials in place of the stack's, and the next `pulumi up` would revert it. So:
   - Image: dispatch `lambda-image.yml` with `deploy` (a code-only update), so the function runs a build with `ProxyGcRegistry`.
   - Env: add `CTBK_REGISTRY_URL=https://ctbk-gbfs-api.hccs-ctbk.workers.dev` and `CTBK_REGISTRY_SECRET` (stack secret `lambda_ctbk_registry_secret`, piped from `.envrc`) to the function's env in `infra/aws_hccs.py`, keeping `GC_ENABLED: '0'`, and `pulumi up` the infra stack. The Lambda doesn't register shards (the api worker's cron reconcile does), so the proxy env changes only the GC path.
4. **Flip `GC_ENABLED` to `'1'`** in `infra/aws_hccs.py` and `pulumi up` again. Watch the `:04` tick's `gc:` lines with `ctbk gbfs lambda logs -a -m 90`. Steady state is ~24 deletions an hour. Until then, superseded rows accumulate at about that rate (~580 a day).

## Row-group index: closed day-rung `avail-v6` tiles (2026-12-30)

The api worker's row-group index fills only shards with ≥ 512 row groups (`MIN_INDEX_RGS`), except rides. The floor was meant to keep the Lambda's constantly rewritten tip shards from churning D1 writes. In `avail-v6`, though, serving reads only registered tiles, and the cron reconcile registers a tile only after its period has closed. After that, only a repair (`ctbk gbfs invalidate`) or a `stale_before` rebuild rewrites it. Either gives it a new etag; the index hit's `If-Match` then fails, and the read falls back to the footer path, which refills the index.

The small tiles that churn are the sub-day ones, superseded within hours by the next rung. Meanwhile a 1-year station chart's `1d`-tier cover is three tiles: `256d` (381 row groups), `64d` (134) and `16d` (34). All three sit under the floor, so every read of them queues on `fetch_guard`'s one footer slot.

**Done (local commit):** `minIndexRgs` exempts `avail-v6/<tier>/<N>d/…` tiles from the floor. Sub-day tiles keep it.

**Footers of the 351 kept cover tiles** (R2 range reads; `tmp/rgi/` in this worktree): 1,719,870 row groups in all.
- 53 tiles are indexed (266,981 row groups).
- Of the 298 that aren't, 261 already have ≥ 512 row groups (1,449,643). They're eligible today but were never read through the index path: fills are lazy, on a station/cell read miss.
- The rule makes 22 more day-rung tiles eligible (2,647 row groups).
- The 15 sub-day cover tiles total 599 row groups, all under 512.

**D1 writes** (~$1 per million rows written; ×2 with the index):
- **This rule's backfill:** ~2.6k rows, ~5.3k writes, ≈ $0.005. Steady state, if every new day-rung tile under the floor is read once: ~0.8k rows a day, ~$0.05 a month.
- **A full backfill of the cover** (`ctbk gbfs rgi backfill -p avail-v6`, only after the GC drain; before it, `rgi_pending` lists all 90k registered keys): ~1.45M rows, ~2.9M writes, ≈ $2.90 once. It would nearly double `pyramid_row_groups` (1.77M rows today: rides 1.03M, smg-v1 0.38M, avail-v6 0.36M). The 15 sub-day cover tiles stay pending (under the floor).
- **Deploying the rule** (with the api worker, step 1 above) needs sign-off; the backfill is optional.

## Row-group index: built at write time, required for big footers (2026-12-30)

Lazy fills left big shards unindexed until a read missed, and a miss parsed a multi-MB footer in the request; production `/api/avail-v3` reached 7–15 s at p95. Requests queued for a single footer slot (`fetch_guard`), which waited by polling. Now the index is built when a shard is written (pyrmts `specs/done/write-time-row-group-index.md`, adopted at `147e151` / dist `3433f02`):
- **Config:** each served pyramid's YAML has a `rowGroupIndex` block: `indexMinFooterBytes: 262144`, `maxFooterBytes: 1048576`, `statsCols` (`dt` plus its cell column). `avail-v6`, `smg-v1`, `rides-start`, `rides-end`. Timelapse reads aren't capped, so the `rides-tl-*` configs have none.
- **Writers** index a shard before registering it when its footer is at least `indexMinFooterBytes`, posting the fill to the api worker's `rgi_put` registry op:
  - the Lambda tick, `pyramid-cascade --fsck`, `ctbk gbfs lambda reconcile` and the local `engine canonicalize` (`ctbk/pyramid_cascade/rgi.py`), which also index rides shards at any size (`indexMinFooterBytes: 0`) and `avail-v6` tiles of a day or longer (`alwaysIndexShards: 1d`, pyrmts `specs/done/always-index-shards.md`, adopted at `87d8ebf` / dist `1e1c616`). The api's `minIndexRgs` exempts the same shards from its read-side fill floor; `gbfs/api/src/fixtures/rgi-policy-cases.json` holds both to the same keys;
  - Batch engine jobs, through the image's `PYRMTS_RGI_SINK=ctbk_engine_src:rgi_sink`, with `CTBK_REGISTRY_SECRET` from Secrets Manager `ctbk/registry-secret` (Pulumi, from stack config). The engine refuses to write a config with the block and no sink.
- **Serving** refuses a miss whose footer is over `MAX_FOOTER_BYTES` (1 MiB, which the configs' `maxFooterBytes` must equal; tested): a 503 with `Retry-After`, a marker in `gbfs/alerts/footer-refusals.json`, and the critical `footer-refused` alert, whose text names the keys to index with `ctbk gbfs rgi fill`. `fetch_guard` and its slot are gone; footers under the cap are read without queueing, and lazy fills remain for small ones.
- **Backfill (2026-12-30):** before the cap, every registered unindexed shard was filled (868 indexed, 3.59M row groups; ≈ $3.60). The largest footer left unindexed is 396 KiB. `ctbk gbfs rgi footers -p <pyramid> -m 1048576` lists unindexed footers, largest first, and exits 1 over the cap.

## Perf note (from the 2026-08-15 backtest)

Current engine throughput ≈ 1M source-rows/s single-job end-to-end (6mo = 123.5M rows in 124.5s). Monthly incremental work is startup-dominated (~1-3 min Batch spinup vs ~1 min compute) — already at the practical floor. Full-history from-scratch (~10-15 min extrapolated) could hit ~2-4 min with a `-V 64`-style fan-out if bulk rebuilds (re-keys, schema changes) ever matter; one flag, not a redesign. The cascade structure (each tier derived from the finer one, fill mode proportional to new data) is already algorithmically optimal — no OoM gains available.
