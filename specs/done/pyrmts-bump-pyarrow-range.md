# Bump pyrmts to `3611dde`: an engine pyarrow range ctbk can install, and windowed tick discovery

From the pyrmts session, 2026-12-23; updated 2026-12-24 with `3611dde`, which implements ctbk's `tick-discovery-without-full-list` spec.

## Why

- Since pyrmts `dc98b58` (2026-11-22), `pyrmts-engine` pinned exactly `pyarrow==26.0.1`. ctbk's Lambda image installs `pyarrow==22.0.0` together with pyrmts wheels built from `~/c/pyrmts` (`gbfs/lambda/Dockerfile`, `gbfs/lambda/deploy-image.py`), so the next `deploy-image.py` would fail to resolve.
  - Reproduced in pyrmts: "pyrmts-engine==0.0.0 depends on pyarrow==26.0.1 … your requirements are unsatisfiable".
- pyrmts `4e2dbcc` fixes this:
  - `pyrmts-engine` takes `pyarrow>=22,<27`.
  - The engine base image pins pyarrow itself (`ARG PYARROW`, default 22.0.0).
  - pyrmts CI runs the whole Python workspace on pyarrow 22 (479 passed) as well as on 26.
- pyrmts `3611dde` implements ctbk's `tick-discovery-without-full-list` spec (pyrmts `specs/done/tick-discovery-without-full-list.md`). Off the hourly fsck slot, a tick HEADs only the shards that became buildable in a trailing window and LISTs nothing; the slot discovers in full. It's opt-in (see Changes).
- The commits from `0e3a230` to `3611dde` change nothing ctbk calls incompatibly:
  - `pyrmts_engine.gc` wraps the new core `pyrmts.gc` with unchanged signatures;
  - `LambdaApp` gains `discovery_window` (default None, today's behavior), `fsck_every` and `fsck_slot`;
  - the rest is new modules (`pyrmts.intervals`, `pyrmts.runs`), docs and pins.
- JS: dist `f610f14` (pyrmts `810bd16`) fixes torn cold reads. `fetchShardData` now range-reads with `If-Match` on the `head` etag and retries when a shard is rewritten between `head` and the reads. Before, that case failed with `parquet file invalid (footer != PAR1)`.

## Changes

1. `pyproject.toml`: `requires-python = ">=3.11"`. Every pyrmts package requires 3.11 since `dc98b58`; the Lambda and engine images are 3.12. Keep `pyarrow==22.0.0`.
2. Bump the three `[tool.uv.sources]` revs from `0e3a230` to `3611dde`, then `uv lock`.
3. Engine image: build and push `pyrmts-engine:3611dde` with the default `PYARROW=22.0.0`, then bump `gbfs/engine/Dockerfile`'s `FROM`.
4. Windowed tick: in `build_lambda_app` (`ctbk/pyramid_cascade/lambda_exec.py`), set `discovery_window=timedelta(hours=1)` on the `LambdaApp`.
   - The defaults `fsck_every='1h'` and `fsck_slot=timedelta(minutes=5)` fit `cron(4/5 * * * ? *)`: the :04 tick is the slot.
   - Modelled on avail-v6's ladder, a 1-hour window holds about 13 candidates per tick (max 23). Each tick HEADs those, plus the key and source slots of each gap it fills.
   - Then check the spec's acceptance: zero LISTs on non-slot ticks, the p50 duration, and Class A via `r2OperationsAdaptiveGroups`.
5. JS, optionally in the same pass: bump the `gbfs/api` (`01cb973`), `gbfs/cascade` and `www` (`55825c1`) dist pins to `f610f14`.
   - Built `pyrmts-cfw` / `pyrmts-geo` reference core `pyrmts` at `#dist`, a floating ref. Pin every pyrmts package to the same SHA, and check that each lockfile resolves a single `pyrmts` copy.
6. Validate:
   - ctbk's tests;
   - `gbfs/lambda/deploy-image.py -n` (build only) to confirm the image resolves;
   - then deploy.

## Notes

- `deploy-image.py` builds the Lambda's pyrmts wheels from the local `~/c/pyrmts` checkout, not the pinned rev, so the Lambda runs whatever that checkout holds at deploy time. Consider building from the pinned rev, e.g. a worktree or `git archive` at the rev.
- Nothing here moves ctbk off pyarrow 22. 25.0.0's Graviton SIGSEGV (2026-07-29) has not been re-tested on 26.
- Other findings from the pyrmts users census (2026-12-23), not needed for this bump:
  - The avail Lambda runs with `GC_ENABLED=0` (`infra/aws_hccs.py`), and D1 holds 86,352 superseded avail-v6 shards. D1 is at 5.03 GB.
  - `rides-tl` has been superseded by `rides-tl-fine` since 10-06 and could be deleted (~0.6 GB per anchor).
  - `StationRidesPanel.tsx:12` still waits on pyrmts #122, which has landed.
  - `timelapse-map.md:89` asks for a count-only metric; pyrmts has a `count` monoid.

## Status (2026-12-24, ctbk session)

Done (`6ab0e179`, `8ce8a8c9`, `f6f8155a`; deployed):
- Changes 1, 2 and 4: Python ≥ 3.11, the three pins at `3611dde`, and `discovery_window=timedelta(hours=1)` in `build_lambda_app`. The lock moved only the pyrmts revs (pyarrow stays 22.0.0).
- `deploy-image.py` builds the wheels from a `git archive` of the pinned rev (the Notes' suggestion). Staging alone produced three `3611dde` wheels; `pyrmts-engine`'s requires `pyarrow<27,>=22`.
- Tests: the hermetic suite passes on the new lock (Python 3.12, pyarrow 22). New tests in `test_lambda_exec.py` pin the app's discovery settings and check that exactly one tick an hour of the v6 schedule (`cron(4/5 * * * ? *)`, read from `infra/aws_hccs.py`) lands in the fsck slot (the :04 tick).
- The image builds in CI: `.github/workflows/lambda-image.yml` runs `deploy-image.py` on an arm64 runner as `ctbk-gha`, pushes `ctbk-avail-lambda:<sha8>`, and with `deploy` replaces only the tick function's code (`-c`). `-5` would rewrite the function's environment from the deploying shell. The role needs the `ImagePush` / `LambdaCodeDeploy` grants in `infra/aws_hccs.py`, applied with a targeted `pulumi up` (`-t` the `ctbk-gha` role and policy). An untargeted `up` also shows a Lambda `environment` diff, but the values match the live ones (compared by hash), so that diff is only how secrets render.
- Deployed 2026-12-25 02:13 UTC: `lambda-image.yml` run 51707469002 (`deploy`), `ctbk-avail-lambda:f6f8155a` (`@sha256:b68f3c91…`). Rollback: `deploy-image.py -c -i 688066488567.dkr.ecr.us-east-1.amazonaws.com/ctbk-avail-lambda@sha256:09fb47b9e958c2580c69403c6f2fd0170e2cba1779982181bccb3677084807f3` (`rac-09fb47b9`, copied into HCCS ECR 2026-09-25).
- Acceptance, first hour: the windowed ticks LIST nothing ("discovery: 12–14 of ~350 expected shards buildable in the last 1:00:00") and take 0.5–3.8 s warm, against ~30 s before (p50 35.7 s over the prior 3 h, ~29 s of it listing 102k keys). The 03:04 slot tick LISTed in full (102,241 keys, 29 s; 38.8 s total) and found only the 3h tiles that had become buildable at 03:00, so the windowed ticks had missed nothing. No errors; new tiles registered and served as before.

Measured and closed (2026-12-29, `scripts/cf-usage.py`):
- **Class A:** LIST fell from ~48.5k to ~7.6k a day, and Class A as a whole from ~77k to ~23k (see `done/cron-r2-d1-ops.md`), consistent with the Lambda's LISTs going from ~29k to ~2.5k.
- **Lambda** (`ctbk-avail-cascade-v5`, 12-22 – 12-30): p50 tick 31.3 s → 3.7 s. Cold starts are back to 0.7–1.2 s: after the first start on the new image hit the 10 s init limit (02:14:58) and the next took 4.25 s, the only outlier was 2.7 s (12-26 23:59). No invocation errored. The daily ~00:05 fills still take 83–120 s (269 s / 6.7 GB on 12-29); 12-21 had a 212 s / 6.8 GB one before the image.
- **Change 3** landed in `b1e6e842`: `ctbk-engine:b1e6e842` (pyrmts `bd92455`, which includes `3611dde`), pushed 12-27, is the `pyrmts-engine` job definition's revision 11.
- **Change 5**, dropped: `gbfs/api` is at dist `7b19869`, which has the `810bd16` torn-read fix; `gbfs/cascade` and `www` stay at `55825c1`, and neither calls `fetchShardData`.

Remaining as of 2026-12-24:
- The bucket's daily Class A over a full day (expected ~29k → ~2.5k/day), with `specs/cron-r2-d1-ops.md`'s comparison (~2026-12-27).
- Cold starts: the first on the new image hit Lambda's 10 s init limit (`Status: timeout`; Lambda re-ran init inside the invoke, and the tick succeeded). The old image's took 0.5–1.1 s. Check the next ones: a first pull of a new image is often slow; if they stay slow, the new code does more at import.
- Change 3: the engine base image `pyrmts-engine:3611dde`, the derived image, and a job-def revision.
- Change 5 (JS dist pins to `f610f14`): not started.
