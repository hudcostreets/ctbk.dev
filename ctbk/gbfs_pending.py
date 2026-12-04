"""`ctbk gbfs pending-days`: the closed days the daily compaction workflow
(`.github/workflows/gbfs-compact.yml`) still owes.

GitHub fires that workflow's cron hours late, and sometimes drops a day's
trigger outright, so "yesterday at run time" skips days. A run that fails
partway also leaves the day's later outputs unbuilt. A day stays pending
until its last per-day output, the `/day` raw bundle
(`gbfs/avail/raw/day/<day>.parquet`), exists; the workflow's earlier
per-day steps skip what a previous attempt already built.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from click import option

from ctbk.gbfs_cli import _r2_client, gbfs

RAW_DAY_PREFIX = 'gbfs/avail/raw/day'


def pending_days(today: date, lookback: int, bundled: set[str]) -> list[str]:
    """The `lookback` closed days before `today` that have no `/day` bundle, oldest first."""
    days = [(today - timedelta(days=n)).isoformat() for n in range(lookback, 0, -1)]
    return [d for d in days if d not in bundled]


def bundled_days(cli, bucket: str, since: date) -> set[str]:
    """Days on or after `since` with a `/day` bundle."""
    out = set()
    start = f'{RAW_DAY_PREFIX}/{since - timedelta(days=1)}.parquet'
    for page in cli.get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix=f'{RAW_DAY_PREFIX}/', StartAfter=start):
        for o in page.get('Contents', []):
            name = o['Key'][len(RAW_DAY_PREFIX) + 1:]
            if name.endswith('.parquet'):
                out.add(name[:-len('.parquet')])
    return out


@gbfs.command('pending-days', help='Print the closed UTC days in the last LOOKBACK whose daily compaction is unfinished (no `gbfs/avail/raw/day/<day>.parquet`), one per line, oldest first. `.github/workflows/gbfs-compact.yml` runs its per-day steps over these. `ctbk/gbfs_pending.py`.')
@option('-k', '--lookback', type=int, default=7, help='Closed days before today (UTC) to consider.')
def pending_days_cmd(lookback: int) -> None:
    cli, bucket = _r2_client()
    today = datetime.now(timezone.utc).date()
    for d in pending_days(today, lookback, bundled_days(cli, bucket, today - timedelta(days=lookback))):
        print(d)
