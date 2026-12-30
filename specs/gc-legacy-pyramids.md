# GC rides<5 + avail<6 (all legacy pyramids + infra)

**Vision (user, 2026-08-15)**: rides-v5 + avail-v6 are the system; everything earlier — pyramids, pollers, builders, serving routes, FE toggles — gets GC'd. No rush; gate on the first fully-auto month (202608, expected early Sept 2026) proving v5's cadence.

## Already done

- rides-v1/v2 (h3): code + 17.5 GB R2 data GC'd 2026-08-15 (`specs/done/h3-gc.md`).
- rides-v3 monthly rebuild: dropped from ci.yml 2026-08-15 (frozen at 202607; `ctbk rides-v3-extend` remains as a manual tool). The v3 'all'-shard merge-patches were the CI runner's OOM-flakiest phase — three validation-run deaths in one afternoon.

- **avail<6 serving + data GC'd 2026-11-21 … 11-23.** `455a45be` dropped `avail` (v3) + `avail-v5` from `PYRAMIDS`, health, alerts, reconcile, `/api/files` and the FE flag (`?pyramid=avail|avail-v5` → 400). The v5 EventBridge tick was disabled 11-22 and, after a clean ~1-day soak (no alerts, avail-v6 min-cover complete), deleted via a targeted `pulumi up` (rule, target, invoke permission; `TICKS` now has only v6). R2 `avail-v5/` (84,558 keys, 167 GB) and `avail-v3/` (25,451 keys, 108 GB) were deleted. D1 dropped the `pyramid_shards` rows for `avail`, `avail-v4` and `avail-v5` (106,587 rows) plus 154 `avail` watermarks, via the new registry-proxy `drop` op (`ctbk gbfs d1 drop`; it refuses watched pyramids). The Lambda `ctbk-avail-cascade-v5` stays: it is config-driven and serves the v6 tick.
- **v3 code GC'd 2026-12-29 (Python/Lambda side).** Removed: `ctbk/avail_v3.py` (its live importers, `station_luc.py` and `avail_loader_replay.py`, take `R2_BUCKET` / `r2_client` / `r2_head` from `pyramid_cascade/lite.py`); `ctbk gbfs cascade tick|gc`, `ctbk gbfs parity`, `ctbk gbfs lambda rebuild` + `pyramid_cascade/rebuild.py`; `lambda_exec`'s LUC chain mode (a config must declare `chains: vocab`, else it is refused); `deploy-image.py`'s v3 `FUNC` / `REBUILD_FUNC` path, so it builds and deploys only the v6 tick function and bakes only `avail-v6.yaml` + `station-vocab.json`; `configs/pyramids/{avail,avail-v4,avail-v5}.yaml`; and the unreferenced v3-era scripts (`scripts/avail-v3-*`, `cascade-orig-parallel.py`, `concordance.py`, `recovery-cascade.sh`, `reduce-from-staging.py`, `reregister-avail-v3-r2.py`, `pyramid-status.py`, `cover-bench.py`, `dump-region-covers.mjs`). The handler's `default_config` and the CLI defaults that named those configs are now `avail-v6` (`engine wipe -C` has no default). The tick's EventBridge input names `avail-v6` explicitly and the function has no config env var, so the old `avail` default only ever applied to a config-less manual invoke. Not yet done: the TS side (`gbfs/cascade/src/avail3`, the CFW's `/avail3` endpoints), and the next tick-image build, which ships these changes to `ctbk-avail-cascade-v5`.

## rides-v3 GC (after 202608 auto-month is green)

- `ctbk/rides_v1.py` wholesale (v3 is its only remaining variant) + `rides-v3-extend`, `rides-v1-build` CLI regs, `import ctbk` wiring, `s2cell`/`pyrmts` deps it alone pulls.
- Worker: `serveRidesV3*`, `VARIANTS`, the parquet-path serve stack in `rides_v1.ts` that v5's inventory-driven path doesn't share; route regex → `rides-v5` only.
- FE: `Pyramid` type → `'v5'` only; drop the toggle + `useRegionCoversV3`'s v3 branch (v5 still uses the covers — rename).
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
    - Delete their R2 output, one prefix per call, each with its trailing slash: `ctbk gbfs r2 rm -p -n …` to preview, then without `-n`. `gbfs/avail/agg=1m/cons=5m/`, `gbfs/avail/agg=1m/cons=15m/`, `gbfs/avail/agg=1m/cons=1h/`, `gbfs/avail/agg=5m/`, `gbfs/avail/agg=15m/`, `gbfs/avail/agg=1h/`, `gbfs/avail/agg=1d/`. **Keep `gbfs/avail/agg=1m/cons=1m/`**: the loader writes it and the avail-v6 tick reads it. The slash matters: `gbfs/avail/agg=1m` or `gbfs/avail/agg=1` would also match it.

- **Superseded `avail-v6` tiles (~100k)**, which the GC would have deleted but which has been off since the 2026-07-28 D1 split (from [`done/cron-r2-d1-ops.md`](done/cron-r2-d1-ops.md)). `D1GcRegistry` reads and deletes over D1 REST, the path that diverged then. A proxy-backed `GcRegistry` (`rows` / `delete_keys` ops on the api's registry proxy) would make re-enabling the GC safe. Deleting the tiles needs sign-off.

## Perf note (from the 2026-08-15 backtest)

Current engine throughput ≈ 1M source-rows/s single-job end-to-end (6mo = 123.5M rows in 124.5s). Monthly incremental work is startup-dominated (~1-3 min Batch spinup vs ~1 min compute) — already at the practical floor. Full-history from-scratch (~10-15 min extrapolated) could hit ~2-4 min with a `-V 64`-style fan-out if bulk rebuilds (re-keys, schema changes) ever matter; one flag, not a redesign. The cascade structure (each tier derived from the finer one, fill mode proportional to new data) is already algorithmically optimal — no OoM gains available.
