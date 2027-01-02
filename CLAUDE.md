# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is **ctbk.dev** - a data pipeline and visualization dashboard for NYC Citi Bike trip data. The project combines:
- Python CLI (`ctbk`) for ETL data processing 
- Vite + React web dashboard at ctbk.dev (a Cloudflare Worker with static assets)
- Automated data ingestion via GitHub Actions
- DVX (a DVC fork) for data versioning, with a Cloudflare R2 remote

## Core Architecture

### Data Pipeline Flow
```
s3://tripdata (.csv.zip) → norm → cons ─┬→ agg (histograms: e_c, se_c, ymrgtb_cd, ymrgtbs_cd, ymrgtbe_cd)
                                        └→ smh → sm → spj
```

The monthly driver is `ctbk update <YYYYMM>` (`ctbk/update.py`) — `norm` reads the `s3://tripdata` `.csv.zip`s **directly** (the old `csv` extract stage is orphaned). Stage outputs are content-addressed in the DVX cache (`.dvc/files/md5/…` in the HCCS R2 bucket `ctbk`, public at `data.ctbk.dev`).

Two serving stacks sit on top of these outputs:
- **Rides** (homepage + `/s/:slug` charts): the **pyrmts** rollup-pyramid — `normalized/*.parquet` tiles built on AWS Batch, registered in Cloudflare D1, served by the CF api worker at `/api/rides` (`rides/{start,end}`: raw `s:<id>` station leaves + materialized `c:<canonical>` rollups, canonical by default, `?raw=1` audit; content-hashed shard keys; monthly `ctbk gbfs rides-extend` — `specs/rides-rekey.md`). Superseded the legacy `ymrgtb_cd.json` / per-station-JSON flow (still reachable via `?tsrc=legacy`). The pyramid rebuild runs separately from `ctbk update` (R2-only writes).
- **Availability**: the GBFS subsystem under `gbfs/` (see below).

The pipeline processes raw Citi Bike `.csv.zip` files through multiple stages:
1. **Normalization**: Read `.csv.zip`s straight from `s3://tripdata`; merge NYC/JC regions, harmonize columns, split by (source, start, end) months
2. **Consolidation**: Combine all records ending in a given month into a single parquet
3. **Aggregation**: Generate histograms by various dimensions (time, station, user type, etc.)
4. **Station metadata**: Compute canonical station info and ride counts between station pairs

### Normalized vs Consolidated Structure
The `s3/ctbk/normalized/` directory contains two types of DVC-tracked outputs per month:

- **`YYYYMM/`** (directory): Output of `ctbk norm create`, contains parquet files split by source month
  - Example: `202006/202005_202006.parquet` = rides from May 2020 tripdata that ended in June 2020
  - Tracked by `YYYYMM.dvc`

- **`YYYYMM.parquet`** (single file): Output of `ctbk cons create`, the canonical consolidated month
  - Combines all records from any normalized directory that end in this month
  - Tracked by `YYYYMM.parquet.dvc`

**Special case**: Months 202001-202101 have additional "v0" input data (`normalized/v0/`) used for backfilling older columns (Gender, Birth Year, Bike ID) that were removed in 202102

### Key Directories
- `/ctbk/` - Python package with CLI and data processing logic
- `/www/` - Vite + React frontend dashboard
- `/s3/` - Local mirror of S3 data structure with DVC tracking
- `/nbs/` - Jupyter notebooks for analysis
- `/gbfs/` - Real-time station availability subsystem (orthogonal to trips ETL)
  - `worker/` — CFW cron `* * * * *`, polls GBFS `station_status.json` → R2 WAL JSONs
  - `loader/` — CFW R2-event queue consumer, ingests WAL → D1 hot-cache (last 7 days)
  - `api/` — CFW serving `/api/stations/*`, `/api/query`, `/api/totals`, `/api/rides`
  - `compact-r2.py` — GHA daily compaction: WAL JSONs → daily/per-station parquet on R2
  - See `docs/pipeline.md` GBFS section + `specs/gbfs-r2-only.md` (migration in flight)

## Essential Commands

### Python CLI Setup
```bash
pip install -e .
```
This installs the `ctbk` command (`pyproject.toml`'s `[project.scripts]`).

### Python Data Processing
```bash
# Process a new month of data
ctbk update 202506

# Generate "station-pairs-json" data, locally, for all months
ctbk station-pairs-json create

# Process specific date ranges for different stages
ctbk normalized -d 202206-202209 create
ctbk aggregated -g "ymd" -a "c" -d 202206-202209 create

# View URLs that would be processed
ctbk normalized -d 202206-202209 urls
```

The `ctbk` CLI has subcommands for each pipeline stage: `zip`, `csv`, `normalized`, `aggregated`, `station-meta-hist`, `station-modes-json`, `station-pairs-json`.

### Key CLI Options
Most `create` commands support:
- `-G, --no-git` - Skip git/DVC workflow integration
- `-e, --engine` - Parquet engine selection (for normalized)
- `-g, --group-by` - Grouping keys (for aggregated)
- `-a, --aggregate-by` - Aggregation keys (for aggregated)

### Frontend Development
```bash
cd www/
pnpm dev            # Development server
pnpm build          # Production build
pnpm lint           # ESLint
pnpm tc             # TypeScript check
pnpm test           # Playwright e2e
pnpm scrns          # Generate screenshots
```

### Testing and Quality
- **Python**: `ctbk/tests/` + `ctbk/pyramid_cascade/tests/` (hermetic; a test needing network/cloud gets the `network` marker). Run with `pytest`; CI runs them via `.github/workflows/py-tests.yml`.
- **Workers**: each `gbfs/<worker>` vitest suite gates its deploy (`gbfs.yml`).
- **Frontend**: Playwright e2e (`www/e2e/`) gates the www deploy (`www.yml`).
- **Live API contract**: `ctbk gbfs api-check` (goldens in `ctbk/api_check_goldens/` for closed rides windows + invariants), daily via `api-check.yml`; after a deliberate data repair, rerun with `-u` and commit the golden diff.
- **Linting**: Use `pnpm lint` for frontend, no Python linting configured

## Data Processing Details

### Current Working Structure
- **Local data**: Stored under `s3/ctbk/` directory mirroring S3 structure
- **DVC integration**: All data files tracked with `.dvc` files for version control
- **Git workflow**: Commands automatically stage DVC changes unless `-G/--no-git` used

### Key CLI Patterns
- Use `-d YYYYMM-YYYYMM` for date ranges
- Each subcommand supports `urls` (preview paths) and `create` (generate data)
- Pipeline stages depend on predecessors (e.g., `aggregated` requires `normalized`)
- Data stored locally in `s3/ctbk/` with DVC tracking

### Storage and Versioning
- **Local development**: Data in `s3/ctbk/` with `.dvc` tracking files
- **Production**: Data synchronized to R2 (bucket `ctbk`, the `r2` remote in `.dvc/config`) via DVX
- **Public access**: Datasets served content-addressed from the DVX cache at `data.ctbk.dev/.dvc/files/md5/…`, browsable at `ctbk.dev/files`. The old AWS bucket `s3://ctbk` (RAC account) is archived in R2 (missing keys under their own names, old versions and strays under `archive/`) and expires 2027-02-01; see `specs/done/rac-ctbk-shutdown.md`.

## Automation

### GitHub Actions
- **CI** (`.github/workflows/ci.yml`): Monthly data ingestion from s3://tripdata
- **Website** (`.github/workflows/www.yml`): Deploys ctbk.dev (CF Workers Assets) on pushes to `main` touching `www/**` (or dispatch; the monthly pipeline dispatches it once at its end); `www` branch = marker of the live commit
- **Tests**: `py-tests.yml` (pytest), `api-check.yml` (daily live-API contract check), plus the per-deploy vitest/Playwright gates
- **Schedules**: GitHub starts scheduled workflows hours late or drops them, so the `ctbk-clock` worker (`gbfs/clock`) starts each one on time via `workflow_dispatch`; each keeps its `schedule:` as a fallback. Adding or changing a `schedule:` cron means updating `gbfs/clock/src/schedules.ts` too; the clock's tests fail until the two match.

### Monthly Data Updates
CI (`.github/workflows/ci.yml`) polls for new Citi Bike data monthly and runs the whole pipeline for the new month via a single driver, `ctbk update` (`ctbk/update.py`):

```bash
ctbk update <YYYYMM>
```

which runs, in order: `norm` → `cons` → `smh -gil` / `smh -gin` → `station-harmonize create -p` (whole-history but incremental: its observations cache's `.dvc` records each consolidated month's md5, so only new or changed months are pulled and re-read; writes the station id map, history and birth dates, copied to `www/public/assets/station-births.json`, plus `station-closures.json`) → `agg` ×5 (`-ge -ac`, `-gse -ac`, `-g ymrgtb -acd`, `-g ymrgtbs -acd`, `-g ymrgtbe -acd`) → `sm` → `spj` → `node www/scripts/gen-station-urls.js` → `ctbk dag -fjson` (`www/public/assets/dag.json`). The rides rollup-pyramid rebuild (R2-only, no DVX artifacts) runs afterward as a separate best-effort CI step. The root `update.sh` is a thin deprecated pointer to this command.

## Development Notes

### Code Style
- Python uses Click for CLI framework
- Frontend uses Vite, React and TypeScript
- Data processing relies heavily on pandas/pyarrow
- Charts use pltly (SVG backend) and uPlot; maps use deck.gl + MapLibre (the GL map), with Leaflet on `/s/:id` and behind `?gl=0`

### Key Dependencies
- **Python**: pandas, pyarrow, boto3, s3fs, dvc-s3, plotly, click
- **Frontend**: Vite, React, @mui/material, pltly, deck.gl, maplibre-gl, leaflet

### Configuration Files
- `pyproject.toml` (+ `uv.lock`) - Python package, dependencies, and the `ctbk` and `yms` CLI entry points
- `www/package.json` - Frontend dependencies and scripts
- ESLint/TypeScript configured for frontend code quality

### Data Version Control
The project uses DVC extensively:
- Data files tracked with `.dvc` files in git
- Remote storage in R2 (bucket `ctbk`; the `r2` remote in `.dvc/config`)
- Use `-G/--no-git` flag to skip DVC workflow during development
