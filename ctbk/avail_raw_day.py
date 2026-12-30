"""Per-day raw availability bundle.

Phase 3 of `specs/multiscale-timeseries-v2.md` (= `specs/avail-day-raw.md`).
Reads the closed day's raw polls (`read_raw_day`: the 24 per-hour shards
`gbfs/avail/h1/<date>/<HH>.parquet` when all are present, else the daily
`gbfs/status/<date>.parquet` from `compact-r2.py`) and writes a single
sorted, row-group-pruned parquet:

    gbfs/avail/raw/day/<YYYY-MM-DD>.parquet

Columns are `RAW_COLS` (station_id, ts, polled_at, the 5 num_*
metric cols, is_installed/renting/returning, last_reported). Sort is
`(station_id, ts)`; row groups via `_write_sorted_parquet` so per-station
queries decode ~10 stations' worth of rows from one row group.

Unlocks fast sub-hour-binned multi-day queries (worker reads N daily files
instead of N×24 hourly shards). See `specs/avail-unified-api.md` for the
worker + FE consumer side.
"""
import subprocess
from pathlib import Path

import pandas as pd
from click import argument
from pandas import DataFrame
from utz import err

from ctbk.cli.base import ctbk
from ctbk.cli.git_dvc_cmd import git_dvc_cmd
from ctbk.util.constants import BKT

R2_BUCKET = BKT
R2_AVAIL_H1_RAW = f's3://{R2_BUCKET}/gbfs/avail/h1'  # input: per-hour raw shards (new compactor, 2026-04-20+)
R2_DAILY_RAW = f's3://{R2_BUCKET}/gbfs/status'       # input: per-day raw parquet (legacy `compact-r2.py`)
R2_AVAIL_RAW_DAY = f's3://{R2_BUCKET}/gbfs/avail/raw/day'

LOCAL_RAW = Path(f'r2/{R2_BUCKET}/gbfs/avail/h1')    # hourly input mirror
LOCAL_DAILY = Path(f'r2/{R2_BUCKET}/gbfs/status')    # daily input mirror
LOCAL_RAW_DAY = Path(f'r2/{R2_BUCKET}/gbfs/avail/raw/day')

# The feed's five per-station counts.
METRIC_COLS = [
    'num_bikes_available',
    'num_ebikes_available',
    'num_docks_available',
    'num_bikes_disabled',
    'num_docks_disabled',
]

# The hourly compactor's raw schema (`gbfs/avail/h1/<date>/<HH>.parquet`); the
# daily parquet carries the same columns (int16 metrics) plus
# `vehicle_types_available`.
RAW_COLS = [
    'station_id', 'ts', 'polled_at', *METRIC_COLS,
    'is_installed', 'is_renting', 'is_returning', 'last_reported',
]
RAW_INT32_COLS = [*METRIC_COLS, 'is_installed', 'is_renting', 'is_returning']


def read_raw_day(
    date: str,
    cols: list[str] = RAW_COLS,
    sync: bool = True,
    h1_dir: Path = LOCAL_RAW,
    daily_dir: Path = LOCAL_DAILY,
) -> DataFrame:
    """One closed day's raw polls.

    The hourly compactor's 24 shards when all are present; otherwise the daily
    compaction parquet (`gbfs/status/<date>.parquet`), which covers every
    captured LU of the day (including generations and 1.1 backup fills) and,
    unlike the minute JSONs it's built from, is never garbage-collected
    (`ctbk gbfs raw-gc`). A partial hourly set is used only when there's no
    daily parquet. Metric/flag columns come back int32 either way."""
    raw_dir = h1_dir / date
    if sync:
        _r2_sync_in(f'{R2_AVAIL_H1_RAW}/{date}/', raw_dir)
    files = sorted(raw_dir.glob('*.parquet'))
    if len(files) < 24:
        daily_local = daily_dir / f'{date}.parquet'
        if sync and not daily_local.exists():
            _r2_cp_in(f'{R2_DAILY_RAW}/{date}.parquet', daily_local)
        if daily_local.exists():
            if files:
                err(f"{date}: only {len(files)} of 24 h1 shards; reading the daily parquet")
            files = [daily_local]
        elif files:
            err(f"WARNING: {date} has only {len(files)} of 24 h1 shards, and no daily parquet")
        else:
            raise FileNotFoundError(
                f"No raw availability data for {date}: "
                f"neither {R2_AVAIL_H1_RAW}/{date}/ nor {R2_DAILY_RAW}/{date}.parquet"
            )
    df = pd.concat([pd.read_parquet(f, columns=cols) for f in files], ignore_index=True)
    return df.astype({c: 'int32' for c in RAW_INT32_COLS if c in cols})


def _r2_sync_in(remote_prefix: str, local_dir: Path):
    """Download from R2 to local mirror via aws s3 sync."""
    local_dir.mkdir(parents=True, exist_ok=True)
    cmd = ['aws', 's3', 'sync', remote_prefix, str(local_dir)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"aws s3 sync failed: {res.stderr}")


def _r2_cp_in(remote_uri: str, local_path: Path) -> bool:
    """Download one R2 object to a local file. Returns False if 404."""
    local_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = ['aws', 's3', 'cp', remote_uri, str(local_path)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode == 0:
        return True
    # 404 / NoSuchKey → return False so caller can fall back.
    err_text = res.stderr or res.stdout
    if 'NoSuchKey' in err_text or '404' in err_text or 'does not exist' in err_text:
        return False
    raise RuntimeError(f"aws s3 cp failed: {err_text}")


def _r2_upload(local_path: Path, remote_uri: str):
    """Upload one file to R2."""
    cmd = ['aws', 's3', 'cp', str(local_path), remote_uri]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"aws s3 cp failed: {res.stderr}")


def _write_sorted_parquet(df: DataFrame, out_path: Path, stations_per_rg: int = 10) -> None:
    """Write df to parquet with row-group size ≈ `stations_per_rg` stations' rows.

    Combined with parquet's per-row-group min/max stats on the leading sort
    column (`station_id`), a reader filtering by one station prunes to a few
    row groups. Tradeoff: smaller RGs blow up footer metadata; larger RGs
    defeat pruning.

    No-ops cleanly on empty DataFrame (writes a 0-row parquet with schema only).
    """
    n = len(df)
    if n == 0:
        df.to_parquet(out_path, index=False)
        return
    n_stations = df['station_id'].nunique()
    # +20% slack for variance in per-station row count. Floor at 100.
    rg = max(100, int(n / n_stations * stations_per_rg * 1.2))
    df.to_parquet(out_path, index=False, engine='pyarrow', row_group_size=rg)


class AvailRawDay:
    NAMES = ['avail_raw_day', 'avr1d']

    def __init__(self, date: str):
        # date = YYYY-MM-DD
        self.date = date

    @property
    def url(self) -> str:
        return str(LOCAL_RAW_DAY / f'{self.date}.parquet')

    def _read_input(self, sync: bool) -> pd.DataFrame:
        return read_raw_day(self.date, sync=sync)

    def create(self, sync: bool = True, upload: bool = False) -> Path:
        df = self._read_input(sync=sync)
        # GBFS feed updates `last_updated` every 60-90s but our poller runs
        # every 60s, so 30-50% of polls re-report the same `ts`. One row per
        # (station, ts).
        df = df.drop_duplicates(subset=['station_id', 'ts'])
        df = df.sort_values(['station_id', 'ts'], kind='mergesort').reset_index(drop=True)

        out_path = Path(self.url)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        # Tried `stations_per_rg=1` (≈1440 rows/rg per spec); regressed worker
        # latency 7-13× because hyparquet parses the full footer eagerly and
        # rg-count dominates parse time on CFW. Stick with shared default
        # (10 stations/rg) until the worker switches to range-read metadata.
        _write_sorted_parquet(df, out_path)
        err(f"avail-raw-day {self.date}: {len(df):,} rows, {out_path.stat().st_size/1024/1024:.1f} MB")
        if upload:
            _r2_upload(out_path, f'{R2_AVAIL_RAW_DAY}/{self.date}.parquet')
        return out_path


@ctbk.command('avail-raw-day', help="Build per-day raw availability bundle from h1 shards.")
@argument('date', type=str)  # YYYY-MM-DD
@git_dvc_cmd
def cmd_raw_day(dry_run: bool, date: str) -> str | None:
    stage = AvailRawDay(date=date)
    if dry_run:
        err(f"Dry run: would write {stage.url}")
        return None
    stage.create()
    return f"Avail raw-day bundle: {date}"
