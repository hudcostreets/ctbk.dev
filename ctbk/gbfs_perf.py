"""`ctbk gbfs perf`: the api's data-request latency, from its `ctbk_perf` Workers Analytics Engine points
(`gbfs/api/src/perf.ts`): per route, worker wall time and the time spent waiting on D1 and on R2
(`gbfs/api/src/io_timing.ts`), as weighted percentiles over a recent window (the dataset keeps ~3 months).

`ctbk gbfs d1 top`: D1's own per-statement analytics (GraphQL `d1QueriesAdaptiveGroups`): which statements ran, how
often, and what they read, wrote and cost in SQL time.

`ctbk gbfs rides-probe`: cache-missing `/api/rides` requests timed from here, each joined to its `wrangler tail`
event for the CPU and wall time the Workers runtime reports (which `performance.now()`, frozen during CPU, can't)."""
from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Thread
from time import monotonic, perf_counter, sleep
from urllib import request as urlrequest
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit

import click
from click import option
from utz import err

from ctbk.gbfs_cli import gbfs, gbfs_d1
from ctbk.pyramid_cascade.d1_http import _db

DATASET = 'ctbk_perf'
UNITS = {'m': 'MINUTE', 'h': 'HOUR', 'd': 'DAY'}
UNIT_KWARGS = {'m': 'minutes', 'h': 'hours', 'd': 'days'}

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


def since_iso(since: str, now: datetime) -> str:
    """`30m` / `6h` / `7d` back from `now`, or an ISO time as is, as GraphQL's `Time` (UTC, seconds)."""
    m = re.fullmatch(r'(\d+)([mhd])', since)
    if not m:
        return since
    n, unit = int(m.group(1)), m.group(2)
    dt = now - timedelta(**{UNIT_KWARGS[unit]: n})
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


ORDERS = {'count': 'count_DESC', 'read': 'sum_rowsRead_DESC', 'written': 'sum_rowsWritten_DESC', 'ms': 'sum_queryDurationMs_DESC'}


def top_graphql(order: str, limit: int) -> str:
    return (
        'query($a: String!, $db: String!, $s: Time!, $u: Time!) { viewer { accounts(filter: {accountTag: $a}) {\n'
        f'  d1QueriesAdaptiveGroups(limit: {limit}, filter: {{databaseId: $db, datetime_geq: $s, datetime_lt: $u}}, orderBy: [{ORDERS[order]}]) {{\n'
        '    count sum { rowsRead rowsWritten queryDurationMs } dimensions { query } } } } }'
    )


def top_lines(groups: list[dict], width: int) -> list[str]:
    """One line per statement: calls, rows read, rows written, summed and mean SQL ms, then its SQL on one line."""
    lines = [f'{"calls":>7}  {"rows read":>10}  {"written":>9}  {"SQL ms":>9}  {"ms/call":>7}  statement']
    for g in groups:
        n, t = g['count'], g['sum']
        sql = ' '.join(g['dimensions']['query'].split())
        lines.append(
            f'{n:>7,}  {t["rowsRead"]:>10,}  {t["rowsWritten"]:>9,}  {t["queryDurationMs"]:>9,.1f}  '
            f'{t["queryDurationMs"] / max(n, 1):>7.2f}  {sql[:width]}'
        )
    return lines


def graphql(q: str, variables: dict) -> dict:
    """POST a GraphQL query to Cloudflare's analytics API (token `CF_TOKEN`)."""
    token = os.environ.get('CF_TOKEN')
    if not token:
        raise click.ClickException('need CF_TOKEN (the repo `.envrc`)')
    req = urlrequest.Request(
        'https://api.cloudflare.com/client/v4/graphql',
        data=json.dumps({'query': q, 'variables': variables}).encode(),
        headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'},
    )
    with urlrequest.urlopen(req, timeout=60) as r:
        out = json.loads(r.read())
    if out.get('errors'):
        raise click.ClickException(f'GraphQL: {[e.get("message") for e in out["errors"]]}')
    return out['data']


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


def aligned(header: list[str], body: list[list[str]]) -> list[str]:
    """Columns padded to their widest cell: the first left-justified, the rest right."""
    widths = [max(len(row[i]) for row in [header, *body]) for i in range(len(header))]
    return [
        '  '.join(c.ljust(w) if i == 0 else c.rjust(w) for i, (c, w) in enumerate(zip(row, widths))).rstrip()
        for row in [header, *body]
    ]


def table(rows: list[dict]) -> list[str]:
    """Aligned lines: a header, then one line per route (ms rounded; means to 1 decimal, MB to 2)."""
    return aligned(HEADER, [[
        r['route'], fmt(r['n']),
        *(fmt(r[k]) for k in ('wall_p50', 'wall_p90', 'wall_p99', 'd1_p50', 'd1_p90', 'r2_p50', 'r2_p90')),
        fmt(r['d1_calls'], 1), fmt(r['d1_rows']), fmt(r['d1_sql_ms'], 1), fmt(r['r2_calls'], 1), fmt(r['r2_mb'], 2),
    ] for r in rows])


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


@gbfs_d1.command('top', help='D1\'s per-statement analytics over a window (GraphQL `d1QueriesAdaptiveGroups`; Cloudflare groups statements by their SQL text, binds excluded): per statement, calls, rows read and written, and summed and mean SQL ms, busiest first. Answers "which statements does a request make, and how many". Analytics lag a minute or two behind.')
@option('-n', '--limit', type=int, default=25, show_default=True, help='Statements to show.')
@option('-o', '--order', type=click.Choice(list(ORDERS)), default='count', show_default=True, help='Sort by calls, rows read, rows written or SQL ms.')
@option('-s', '--since', default='1h', show_default=True, help='Window start: `<N>m`, `<N>h`, `<N>d` back, or an ISO time (UTC).')
@option('-u', '--until', help='Window end, as `-s` (default now).')
@option('-w', '--width', type=int, default=160, show_default=True, help='Truncate each statement\'s SQL to this many characters.')
def gbfs_d1_top(limit: int, order: str, since: str, until: str | None, width: int) -> None:
    acct = os.environ.get('CLOUDFLARE_ACCOUNT_ID')
    if not acct:
        raise click.ClickException('need CLOUDFLARE_ACCOUNT_ID (the org `.envrc`)')
    now = datetime.now(timezone.utc)
    variables = {'a': acct, 'db': _db(None), 's': since_iso(since, now), 'u': since_iso(until, now) if until else now.strftime('%Y-%m-%dT%H:%M:%SZ')}
    data = graphql(top_graphql(order, limit), variables)
    groups = data['viewer']['accounts'][0]['d1QueriesAdaptiveGroups']
    err(f'{len(groups)} statements, {variables["s"]} → {variables["u"]}')
    for line in top_lines(groups, width):
        print(line)


API = 'https://ctbk-gbfs-api.hccs-ctbk.workers.dev'
API_DIR = Path(__file__).resolve().parent.parent / 'gbfs' / 'api'
SERVER_TIMING_RE = re.compile(r'(\w+)(?:;dur=([\d.]+))?(?:;desc="([^"]*)")?')
PROBE_HEADER = ['request', 'cache', 'first byte', 'worker', 'D1 calls', 'R2 calls', 'R2 KB', 'CPU', 'wall', 'colo']


def server_timing(header: str) -> dict[str, tuple[float | None, str]]:
    """`Server-Timing` entries: name → (dur ms, desc)."""
    return {
        m[1]: (float(m[2]) if m[2] else None, m[3] or '')
        for m in SERVER_TIMING_RE.finditer(header)
    }


def desc_count(desc: str, unit: str) -> int | None:
    """The `<n> <unit>` figure in a `Server-Timing` desc, e.g. `calls` in `"15 calls, 1613 rows read"`."""
    m = re.search(rf'(\d+) {unit}', desc)
    return int(m[1]) if m else None


def tail_events(text: str) -> list[dict]:
    """The objects `wrangler tail --format json` prints back to back (pretty-printed); a trailing partial one is skipped."""
    dec, i, n, out = json.JSONDecoder(), 0, len(text), []
    while True:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            return out
        try:
            obj, i = dec.raw_decode(text, i)
        except json.JSONDecodeError:
            return out
        out.append(obj)


@dataclass
class Probe:
    label: str
    url: str
    status: int
    cache: str
    first_byte_ms: float
    timing: dict[str, tuple[float | None, str]]
    cpu: int | None = None
    wall: int | None = None
    colo: str | None = None


def probe_lines(probes: list[Probe]) -> list[str]:
    """One aligned line per probe: edge-cache outcome, ms to first byte (from here), `worker;dur`, D1 and R2 calls and
    R2 KB (`Server-Timing`), and the tail event's CPU and wall ms."""
    def cell(x, digits: int = 0) -> str:
        return '-' if x is None else fmt(x, digits)
    body = []
    for p in probes:
        d1 = p.timing.get('d1', (None, ''))[1]
        r2 = p.timing.get('r2', (None, ''))[1]
        r2_bytes = desc_count(r2, 'bytes')
        body.append([
            p.label, p.cache if p.status == 200 else f'{p.cache} {p.status}', cell(p.first_byte_ms), cell(p.timing.get('worker', (None,))[0]),
            cell(desc_count(d1, 'calls')), cell(desc_count(r2, 'calls')), cell(None if r2_bytes is None else r2_bytes / 1e3),
            cell(p.cpu), cell(p.wall), p.colo or '-',
        ])
    return aligned(PROBE_HEADER, body)


def next_month_start(now: datetime) -> str:
    y, m = (now.year + 1, 1) if now.month == 12 else (now.year, now.month + 1)
    return f'{y:04d}-{m:02d}-01T00:00:00.000Z'


@gbfs.command('rides-probe', help='Time cache-missing `/api/rides` requests (each anchor × bin budget, whole history by default) from here, and join each to its `wrangler tail` event for the CPU and wall ms the runtime reports. Per request: edge-cache outcome, ms to first byte, `worker;dur`, D1 and R2 calls and R2 KB (`Server-Timing`), CPU, wall, colo. A `probe` query param (ignored by the api, part of the cache key) makes every request a miss. Needs `CF_TOKEN` (tail) and `pnpm` deps in `gbfs/api`.')
@option('-a', '--anchor', 'anchors', multiple=True, default=('start', 'end'), show_default=True, help='Anchors to request (repeatable).')
@option('-b', '--bin-budget', 'budgets', multiple=True, type=int, default=(181, 182, 183), show_default=True, help='`bin_budget`s to request per anchor (repeatable).')
@option('-c', '--cells', default='c:5542.04', show_default=True, help='`cells` param.')
@option('-f', '--from', 'from_', default='2013-06-01T00:00:00Z', show_default=True, help='`from` param.')
@option('-t', '--to', help='`to` param (default: the start of next month, UTC).')
@option('-T', '--no-tail', is_flag=True, help='Skip `wrangler tail` (no CPU / wall / colo).')
@option('-u', '--url', 'base', default=API, show_default=True, help='Api base URL.')
@option('-w', '--wait', type=float, default=60, show_default=True, help='Max seconds to wait for tail events after the last request.')
@option('-W', '--warmup', type=float, default=12, show_default=True, help='Seconds to let the tail connect before the first request.')
def gbfs_rides_probe(
    anchors: tuple[str, ...],
    budgets: tuple[int, ...],
    cells: str,
    from_: str,
    to: str | None,
    no_tail: bool,
    base: str,
    wait: float,
    warmup: float,
) -> None:
    now = datetime.now(timezone.utc)
    nonce = now.strftime('%Y%m%dT%H%M%S')
    tail = None
    chunks: list[str] = []
    if not no_tail:
        token = os.environ.get('CF_TOKEN')
        if not token:
            raise click.ClickException('need CF_TOKEN (the repo `.envrc`) for `wrangler tail`; or pass -T')
        tail = subprocess.Popen(
            ['pnpm', 'exec', 'wrangler', 'tail', 'ctbk-gbfs-api', '--format', 'json'],
            cwd=API_DIR, env={**os.environ, 'CLOUDFLARE_API_TOKEN': token},
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )
        reader = Thread(target=lambda: chunks.extend(tail.stdout), daemon=True)
        reader.start()
        err(f'tail started; waiting {warmup:g}s for it to connect')
        sleep(warmup)
    probes = []
    try:
        for anchor in anchors:
            for budget in budgets:
                params = {'cells': cells, 'bbox': '40.6,-74.1,40.9,-73.8', 'from': from_, 'to': to or next_month_start(now), 'anchor': anchor, 'bin_budget': budget, 'probe': nonce}
                url = f'{base}/api/rides?{urlencode(params, safe=":,")}'
                t0 = perf_counter()
                req = urlrequest.Request(url, headers={'User-Agent': 'ctbk-rides-probe'})
                try:
                    with urlrequest.urlopen(req, timeout=60) as r:
                        fb = (perf_counter() - t0) * 1e3
                        r.read()
                        status, headers = r.status, r.headers
                except HTTPError as e:
                    fb, status, headers = (perf_counter() - t0) * 1e3, e.code, e.headers
                probes.append(Probe(f'{anchor} {budget}', url, status, headers.get('X-Cache', 'MISS'), fb, server_timing(headers.get('Server-Timing', ''))))
                err(f'{anchor} {budget}: {status} in {fb:.0f} ms')
        if tail:
            by_label = {p.label: p for p in probes}
            deadline = monotonic() + wait
            while True:
                for ev in tail_events(''.join(chunks)):
                    req = (ev.get('event') or {}).get('request') or {}
                    q = parse_qs(urlsplit(req.get('url', '')).query)
                    if q.get('probe') != [nonce]:
                        continue
                    if (p := by_label.get(f'{q["anchor"][0]} {q["bin_budget"][0]}')) and p.cpu is None:
                        p.cpu, p.wall, p.colo = ev.get('cpuTime'), ev.get('wallTime'), (req.get('cf') or {}).get('colo')
                missing = sum(p.cpu is None for p in probes)
                if not missing or monotonic() > deadline:
                    break
                sleep(2)
            if missing:
                err(f'{missing} request(s) got no tail event within {wait:g}s')
    finally:
        if tail:
            tail.terminate()
            tail.wait(10)
    for line in probe_lines(probes):
        print(line)
