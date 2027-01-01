"""`ctbk gbfs perf`: the api's data-request latency, from its `ctbk_perf` Workers Analytics Engine points
(`gbfs/api/src/perf.ts`): per route, worker wall time and the time spent waiting on D1 and on R2
(`gbfs/api/src/io_timing.ts`), as weighted percentiles over a recent window (the dataset keeps ~3 months)."""
from __future__ import annotations

import json
import os
import re
from urllib import request as urlrequest
from urllib.error import HTTPError

import click
from click import option
from utz import err

from ctbk.gbfs_cli import gbfs

DATASET = 'ctbk_perf'
UNITS = {'m': 'MINUTE', 'h': 'HOUR', 'd': 'DAY'}

# (output name, SQL): `_sample_interval` weights each point by how many it stands for.
W = '_sample_interval'
COLUMNS = [
    ('n', f'SUM({W})'),
    ('wall_p50', f'quantileWeighted(0.5)(double1, {W})'),
    ('wall_p90', f'quantileWeighted(0.9)(double1, {W})'),
    ('wall_p99', f'quantileWeighted(0.99)(double1, {W})'),
    ('d1_p50', f'quantileWeighted(0.5)(double3, {W})'),
    ('d1_p90', f'quantileWeighted(0.9)(double3, {W})'),
    ('r2_p50', f'quantileWeighted(0.5)(double7, {W})'),
    ('r2_p90', f'quantileWeighted(0.9)(double7, {W})'),
    ('d1_calls', f'SUM(double4 * {W}) / SUM({W})'),
    ('d1_rows', f'SUM(double6 * {W}) / SUM({W})'),
    ('d1_sql_ms', f'SUM(double5 * {W}) / SUM({W})'),
    ('r2_calls', f'SUM(double8 * {W}) / SUM({W})'),
    ('r2_mb', f'SUM(double9 * {W}) / SUM({W}) / 1000000'),
]
HEADER = ['route', 'n', 'wall p50', 'p90', 'p99', 'D1 wait p50', 'p90', 'R2 wait p50', 'p90', 'D1 calls', 'rows read', 'SQL ms', 'R2 calls', 'R2 MB']


def interval(since: str) -> str:
    """`30m` / `6h` / `7d` → an Analytics Engine SQL interval."""
    m = re.fullmatch(r'(\d+)([mhd])', since)
    if not m:
        raise click.BadParameter(f'expected <N>m, <N>h or <N>d, got {since!r}', param_hint='-s')
    return f"INTERVAL '{m.group(1)}' {UNITS[m.group(2)]}"


def perf_sql(cache: str, env: str, since: str, route: str | None) -> str:
    """Per-route stats over `since`, for one cache outcome and deploy env. Misses count only points carrying D1/R2
    times (every miss since the api's I/O timing does some), so misses recorded before it don't read as 0 ms waits."""
    where = [f'timestamp > NOW() - {interval(since)}', f"blob4 = '{cache}'", f"blob7 = '{env}'"]
    if route:
        where.append(f"blob1 = '{route}'")
    if cache == 'miss':
        where.append('double4 + double8 > 0')
    cols = ',\n  '.join(f'{sql} AS {name}' for name, sql in COLUMNS)
    return (
        f'SELECT blob1 AS route,\n  {cols}\n'
        f'FROM {DATASET}\n'
        f'WHERE {" AND ".join(where)}\n'
        'GROUP BY route ORDER BY n DESC FORMAT JSON'
    )


def query(sql: str) -> list[dict]:
    """POST `sql` to the account's Analytics Engine SQL API (`CLOUDFLARE_ACCOUNT_ID`, token `CF_TOKEN`)."""
    acct, token = os.environ.get('CLOUDFLARE_ACCOUNT_ID'), os.environ.get('CF_TOKEN')
    if not acct or not token:
        raise click.ClickException('need CLOUDFLARE_ACCOUNT_ID and CF_TOKEN (the repo `.envrc`s)')
    req = urlrequest.Request(
        f'https://api.cloudflare.com/client/v4/accounts/{acct}/analytics_engine/sql',
        data=sql.encode(), method='POST', headers={'Authorization': f'Bearer {token}'},
    )
    try:
        with urlrequest.urlopen(req, timeout=60) as r:
            return json.loads(r.read())['data']
    except HTTPError as e:
        raise click.ClickException(f'Analytics Engine SQL: HTTP {e.code}: {e.read().decode()[:500]}')


def fmt(x, digits: int = 0) -> str:
    return f'{float(x):,.{digits}f}'


def table(rows: list[dict]) -> list[str]:
    """Aligned lines: a header, then one line per route (ms rounded; means to 1 decimal, MB to 2)."""
    body = [[
        r['route'], fmt(r['n']),
        *(fmt(r[k]) for k in ('wall_p50', 'wall_p90', 'wall_p99', 'd1_p50', 'd1_p90', 'r2_p50', 'r2_p90')),
        fmt(r['d1_calls'], 1), fmt(r['d1_rows']), fmt(r['d1_sql_ms'], 1), fmt(r['r2_calls'], 1), fmt(r['r2_mb'], 2),
    ] for r in rows]
    widths = [max(len(row[i]) for row in [HEADER, *body]) for i in range(len(HEADER))]
    return [
        '  '.join(c.ljust(w) if i == 0 else c.rjust(w) for i, (c, w) in enumerate(zip(row, widths))).rstrip()
        for row in [HEADER, *body]
    ]


@gbfs.command('perf', help='Latency of the api\'s data routes (`/api/avail[/cells]`, `/api/rides[/cells]`, `/api/tl`) over a recent window, from the `ctbk_perf` Analytics Engine points: per route, request count, worker wall-time percentiles (ms), the wall time spent waiting on D1 and on R2 (parallel calls counted once), and per-request means of D1 calls, rows read and SQL ms, and R2 calls and MB read. Points are sampled; counts and percentiles are weighted by `_sample_interval`. `gbfs/api/src/perf.ts`, `io_timing.ts`.')
@option('-c', '--cache', type=click.Choice(['miss', 'hit', 'error']), default='miss', show_default=True, help='Edge-cache outcome to report.')
@option('-e', '--env', 'env_name', type=click.Choice(['prod', 'dev']), default='prod', show_default=True, help='Deploy env (both write the same dataset).')
@option('-q', '--sql', 'print_sql', is_flag=True, help='Print the SQL; query nothing.')
@option('-r', '--route', help='Only this route, e.g. `/api/rides`.')
@option('-s', '--since', default='1d', show_default=True, help='Window: `<N>m`, `<N>h` or `<N>d` back from now.')
def gbfs_perf(cache: str, env_name: str, print_sql: bool, route: str | None, since: str) -> None:
    sql = perf_sql(cache, env_name, since, route)
    if print_sql:
        print(sql)
        return
    rows = query(sql)
    if not rows:
        err(f'no {cache} points in the last {since}')
        return
    for line in table(rows):
        print(line)
