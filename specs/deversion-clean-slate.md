# De-version clean slate: `avail` / `rides` / `smg`

**Goal:** purge *all* version suffixes from the pyramid data model — names,
endpoints, R2 prefixes, D1 rows, configs, FE, CLI, docs — so the project reads
as if the current SOTA were one-shotted. The digits (`avail-v2…v6`, `rides-v3`,
`rides-v5`, `smg-v1`) count *failed development attempts*, not information worth
carrying. Current SOTA is the real "v1"; drop the number entirely.

Explicit owner decisions (2026-09-11):
- **Rename the endpoints too** (`/api/avail-v3` → `/api/avail`, etc.). The
  name↔version decoupling was defended as letting server-side pyramid cutovers
  skip FE churn — but this is a solo, unpublicized surface: coordinated FE+API
  deploys are cheap, no external consumers hold `/api/*` URLs, and the caches
  are cold enough that now is the moment to defrag. Keep the *pin mechanism*
  (`DEFAULT_PYRAMID` + `?pyramid=`) as a dormant capability; drop the
  version-named flag options.
- **"Forest fire":** err toward clearing cruft. Delete superseded R2 data and
  registry rows; leave no `-vN` strings behind.
- **Post-cutover, one dedicated pass.** Destructive + wide surface → keep it out
  of the RAC→HCCS flag-day. Runs on the survivor account (HCCS) once cutover is
  done.

## Status (2026-12-30)

Owner go-ahead to start: 2026-12-30.

**Already done:** rides is `rides-start` / `rides-end` (R2 `rides/start/`, `rides/end/`) behind `/api/rides`. The losers are purged: `avail-v2…v5`, `rides-v3`, `rides-v5` and `avail-geo` are gone from both the registry and R2 (RAC's copies too, 2026-11-23).

**Left** (registry: `avail-v6` 376 rows, `smg-v1` 1,588, `rides-start` / `rides-end` 307 each; R2 top level checked the same day):

| what | now | → | size |
|---|---|---|---|
| avail endpoint | `/api/avail-v3[/cells]` | `/api/avail[/cells]` | code |
| smg pyramid | `smg-v1` (config, R2 prefix, registry) | `smg` | 1,602 objects, 41.6 GB; 1,588 registry rows; ~2.5M index rows |
| avail pyramid | `avail-v6` | `avail` | 15,880 objects, 70 GB, of which 376 are registered; ~1.7M index rows |
| Lambda | `ctbk-avail-cascade-v5`, rule `ctbk-avail-cascade-v6-tick` | `ctbk-avail-cascade`, `ctbk-avail-cascade-tick` | Pulumi replace |
| empty bitmaps | `empty-v1p/` (current), `empty-v1/` (1 object) | `empty/`; delete `empty-v1/` | 1,630 objects, 0.04 GB |
| identifiers, files, prose | `serveAvailV3`, `rides_v1.ts`, `useRidesV1`, `test_rides_v5_golden.py`, `avail-v3`/`v5` history in comments, … | unversioned | code |

**Keep:** `poller-v11` and `gbfs/probe/v11/` name the GBFS 1.1 feed, an external spec version rather than an attempt count. Also `list_objects_v2` and other third-party names, and `specs/done/` (dated records).

### Phases
Each phase is one deployable unit; the data phases need sign-off (D1 writes, R2 copies and deletes, infra).
1. **Code only.** Serve `/api/avail[/cells]`, keeping `/api/avail-v3` as an alias until the www deploy that switches the FE is live; drop the alias in a follow-up. Rename identifiers and files, and rewrite or drop comments that cite dead versions. Drop the FE flag's `avail-v6` option; `default` and the `?pyramid=` pin stay, dormant. The perf dataset's `route` label changes with the path, so the Analytics Engine series restarts under `/api/avail`.
   - *Progress:* two commits, so the api serves `/api/avail` before the FE calls it: the api + CLI side (alias kept, both paths share edge-cache entries via `availCacheUrl`), then the FE side (callers, identifiers, `ridesV1.ts` → `ridesHooks.ts`, flag option dropped). Both live 2026-12-30 (`a33dad41`, `560c3c53`; prod FE verified calling `/api/avail`). Then a third commit drops the `/api/avail-v3` alias (`availCacheUrl` now only resolves the default pyramid). Left: the `avail-v6.yaml` header's version history (rewritten with the phase 3 rename).
   - *Found on the way:* `ci.yml` still pulls the previous month's consolidated parquet and `station-observations.parquet` for the retired rides base build (`rides-v1-build`); `ctbk update` no longer reads either, so both pulls look removable.
2. **`smg-v1` → `smg`.** Server-side R2 copy of the shards to `smg/`. Move the registry rows (`pyramid`, `key`) and their row-group index rows onto the new keys in place: an UPDATE per row, about 2.6M rows written (re-indexing the copies and pruning the old keys' rows would write twice that). D1's included 50M rows written per cycle (24th → 23rd) is shared by every HCCS database, so this costs money only if the cycle runs over. `smg-v1` has no watermark rows. Rename the config, the `gbfs-compact.yml` fill step and the FE's `pyramid=smg-v1`. Run between daily fills (00:15Z), then delete `smg-v1/`.
   - *Done 2027-01-02* (`8804efc8`, `4e5c09e5`, and the cleanup commit that followed). The api's `rekey` registry op (`gbfs/api/src/registry_rename.ts`) moves each shard's registry row and the index rows of its current object (matched by etag) onto the new name and key, one D1 batch per call, so each shard flips whole. `ctbk gbfs d1 rename FROM TO` drives it: it refuses shards whose R2 copy is missing or differs, counts the rows first, then moves them in batches of about 40k rows. While rows sat under both names, serving (`AliasedShardIndex`), the tip alert and the reconcile cron read both (`REGISTRY_ALIASES`, empty again now, kept for phase 3), and `?pyramid=smg-v1` was an alias for `smg` until the FE asked for `smg`.
   - *Numbers:* `ctbk gbfs r2 cp -r smg-v1 smg` copied 1,639 objects (42.1 GB) server-side in 55 s, with etags and sizes unchanged, so the index rows stayed valid. The move: 1,611 registry rows, 748 file rows, 2,548,763 row groups and 6,104 fences in 71 calls over about 30 s. D1 counted 2,560,448 rows written, 1.00 per row moved. D1 twice answered "overloaded" (too much work in a 10-second window), and the CLI's retries went through. Serving returned identical records before, during and after the move.
   - *Gap found:* the move list came from the registry alone, but the fill indexes an open period's shards before reconcile registers them (once the period ends). Six such shards (`*/4d/2026-12-29` in five tiers, `1m/2d/2026-12-31`; 20,406 row groups) kept their index rows under `smg-v1/` keys, and `ctbk gbfs rgi prune` dropped them. At 01:00Z their periods ended, and reconcile registered the `smg/` copies with no index. `smg/5m/4d/2026-12-29`'s footer is 1,056,118 bytes, over the 1 MiB limit, so station-page requests reading it got 503s for about 15 minutes, until `ctbk gbfs rgi fill` re-indexed the six (40,818 rows). `ctbk gbfs d1 rename` now also moves the index rows of unregistered keys under the old prefix (the api's `rgi_keys` op lists them).
   - Then `smg-v1/` was deleted from R2, and `REGISTRY_ALIASES` emptied (kept for phase 3).
3. **`avail-v6` → `avail`.** As in phase 2, with the Lambda tick rule disabled during cutover. Copy only what serving and the cascade read: the 376 registered shards plus the open periods' lower-rung tiles that the extension fill reads. Settle that set first. The other ~15.5k objects are the unregistered-scaffold leak; delete them rather than copy. Index rows ≈ 1.7M (≈ $3.5–7). Also: the api's `AVAIL_DAY_RUNG` regex and the policy fixture (unless the read-side exemption is gone by then), `DEFAULT_PYRAMID`, the EventBridge input, and `deploy-image.py`'s `CONFIGS`.
4. **Lambda names.** A new function and rule under clean names, then delete the old ones (a tick or two of gap). Update `LAMBDA_FUNC`, `deploy-image.py`'s `FUNC` and the docs.
5. **`empty-v1p` → `empty`.** Copy 1,630 small objects and delete `empty-v1/`. Update `ctbk/gbfs_empty.py`, `/api/empty` and the FE.
6. **Gate.** A test fails on `-v<N>` tokens outside an allowlist (GBFS `v11`, third-party names, `specs/done/`).

## Target names (survivor ← current SOTA)

| kind            | current                     | → clean      |
|-----------------|-----------------------------|--------------|
| avail pyramid   | `avail-v6`                  | `avail`      |
| avail R2 prefix | `avail-v6/`                 | `avail/`     |
| avail endpoint  | `/api/avail-v3`             | `/api/avail` |
| rides pyramid   | `rides-v5-start`/`-end`     | `rides-start`/`-end` (or `rides/start`,`rides/end`) |
| rides R2 prefix | `rides-v5/`                 | `rides/`     |
| rides endpoint  | `/api/rides-v5`, `/api/rides-v3` | `/api/rides` |
| smg pyramid     | `smg-v1`                    | `smg`        |
| smg R2 prefix   | `smg-v1/`                   | `smg/`       |
| smg config      | `configs/pyramids/smg-v1.yaml` | `configs/pyramids/smg.yaml` |

Worker names (`ctbk-gbfs-*`) and the D1 (`ctbk-gbfs`) carry no version → leave.

## Collisions (must purge-before-claim)
- Registry name `avail` is **already the avail-v3 pyramid**; R2 has both `avail/`
  and `avail-v3/`. Delete the old `avail`/`avail-v3` (data + rows) *first*, then
  rename `avail-v6` → `avail` and re-key its shards to `avail/`.
- Verify `rides` prefix/name is free before claiming it.

## Purge list (superseded — delete on the survivor; retire with RAC)
`avail-v2`, `avail-v3`, `avail-v4`, `avail-v5`, `avail-v3-*` experiment
prefixes, `avail-geo`(?), `rides-v3`, plus the `avail-v3`/`avail-v5` copies
made to HCCS during migration (unnecessary — only `avail-v6` is the survivor).
Enumerate authoritatively from `pyramid_shards` (distinct `pyramid`) + `rclone
lsf R:ctbk/ --dirs-only` at execution time.

## Rename surface (one coherent pass)
1. **R2**: move survivor shards to clean prefixes (`avail-v6/`→`avail/`, …). Big
   objects → server-side copy on the account, then delete old.
2. **D1**: rewrite `pyramid_shards`/`pyramid_watermarks` `pyramid` values + `key`
   column to clean names/prefixes; drop superseded rows. (The row-group index is
   a lazy cache keyed by R2 key: `ctbk gbfs rgi prune` drops the old keys' rows,
   and serving re-fills.)
3. **api**: `PYRAMIDS` map keys + `keyTemplate`s, `DEFAULT_PYRAMID`, route
   strings (`serveAvailV3`→`serveAvail`, path `/api/avail-v3`→`/api/avail`),
   `RECONCILE_PYRAMIDS`, og/reconcile prefixes.
4. **FE**: `API_BASE` route paths, `availPyramid` flag (drop `avail-v5/v6`
   options), cache keys (`station-avail-v5`→…), comments. (The `availSrc`
   escape hatch to the `totals` path is gone, 2026-12-29.)
5. **configs/pyramids/*.yaml**, **`ctbk gbfs` CLI** subcommands/flags that name
   versions, **engine** (`ctbk_engine_src` factory names), **gbfs-compact.yml**
   fill steps, **docs/specs** (CLAUDE.md, pipeline.md, prior specs).
6. **Pin mechanism**: keep `?pyramid=`/`DEFAULT_PYRAMID` dormant; remove the
   version-named flag UI. (Decision: keep vs. fully remove the flag.)

## Sequencing
1. Complete RAC→HCCS cutover on the *current* (versioned) names.
2. Then this pass on HCCS: purge losers → re-key survivors to clean names →
   update api/FE/config/CLI/docs → coordinated FE+API deploy → verify.
3. One-shot verification: no `-v[0-9]` in code/config/docs; every FE view + the
   engine/GHA fill path resolves against clean names.
