#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3", "click", "requests"]
# ///
"""Per-day Cloudflare usage for ctbk (R2 operations, D1 rows), plus the post-deploy checks that go with it.

Read-only. The Cloudflare token comes from the first of `$CF_TOKEN` / `$CLOUDFLARE_API_TOKEN` that's set (it is
never printed); run under the repo's env, e.g. `direnv exec ~/c/hccs/ctbk scripts/cf-usage.py r2-daily -s 2026-12-20`.

Subcommands:
    r2-daily      R2 Class A / Class B operations per UTC day, by action, with HEAD 404s (`r2OperationsAdaptiveGroups`).
    r2-objects    Top objects for one action (and status) over a window: which keys the LISTs / HEAD 404s are.
    d1-daily      D1 queries and rows read / written per UTC day (`d1AnalyticsAdaptiveGroups`).
    d1-minutes    D1 rows read per minute against the `tk-cfw` meter's budgets (:00 vs other minutes, heaviest minutes).
    d1-queries    Top D1 statements by rows read (or written, `-W`) over a window (`d1QueriesAdaptiveGroups`).
    rows-read     GET URLs and print each response's `X-D1-Rows-Read` header (the `tk-cfw` meter).
    logs          Workers Logs (Observability) events whose message contains a needle, e.g. over-budget meter lines.
    lambda        Lambda `REPORT` / `INIT_REPORT` lines from CloudWatch Logs, summarized per day (AWS profile).

Windows: `-s/--since` and `-u/--until` take `YYYY-MM-DD`, ISO 8601, `now`, or a relative `-3d` / `-6h`. Daily tables
cover full UTC days, `[since, until)`.
"""
import json
import os
import re
import sys
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from functools import partial
from statistics import median, quantiles

import click
import requests
from click import argument, group, option, pass_context

err = partial(print, file=sys.stderr)

GQL = 'https://api.cloudflare.com/client/v4/graphql'
API = 'https://api.cloudflare.com/client/v4'
HCCS_ACCOUNT = '2363642879f18d37d52dca114059937e'
CTBK_GBFS_DB = '845e34bb-d138-4076-9955-5909e30d4323'
TOKEN_VARS = ('CF_TOKEN', 'CLOUDFLARE_API_TOKEN')
ROWS_READ_HEADER = 'X-D1-Rows-Read'

# https://developers.cloudflare.com/r2/pricing/#class-a-operations
CLASS_A = {
    'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload',
    'CreateMultipartUpload', 'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy',
    'ListParts', 'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration',
}
CLASS_B = {
    'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation',
    'GetBucketCors', 'GetBucketLifecycleConfiguration',
}
FREE = {'DeleteObject', 'DeleteObjects', 'DeleteBucket', 'AbortMultipartUpload'}

_REL = re.compile(r'^([-+]?)(\d+)([smhdw])$')
_UNIT_S = {'s': 1, 'm': 60, 'h': 3600, 'd': 86400, 'w': 7 * 86400}


def parse_when(s: str) -> datetime:
    """`now`, `-7d`, `YYYY-MM-DD` or ISO 8601 → aware UTC datetime."""
    s = s.strip()
    if s == 'now':
        return datetime.now(timezone.utc)
    m = _REL.match(s)
    if m:
        sign = -1 if m.group(1) == '-' else 1
        return datetime.now(timezone.utc) + timedelta(seconds=sign * int(m.group(2)) * _UNIT_S[m.group(3)])
    dt = datetime.fromisoformat(s.replace('Z', '+00:00'))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def iso_z(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def token() -> str:
    for var in TOKEN_VARS:
        if os.environ.get(var):
            return os.environ[var]
    raise click.ClickException(f'none of {", ".join(TOKEN_VARS)} is set (run under `direnv exec <ctbk root>`)')


def gql(query: str, variables: dict, account: str) -> dict:
    """POST a GraphQL Analytics query; return `viewer.accounts[0]`. Errors raise."""
    r = requests.post(
        GQL,
        headers={'Authorization': f'Bearer {token()}', 'Content-Type': 'application/json'},
        json={'query': query, 'variables': {'account': account, **variables}},
        timeout=60,
    )
    r.raise_for_status()
    body = r.json()
    if body.get('errors'):
        raise click.ClickException(f'GraphQL errors: {json.dumps(body["errors"])[:1500]}')
    return body['data']['viewer']['accounts'][0]


def fmt(n) -> str:
    return '-' if n is None else f'{int(n):,}'


def print_table(header: list[str], rows: list[list], as_json: bool):
    """Right-aligned table (first column left-aligned) to stdout, or one JSON object per row."""
    if as_json:
        for row in rows:
            print(json.dumps(dict(zip(header, row))))
        return
    cells = [header] + [[r[0]] + [fmt(v) if isinstance(v, (int, float)) else str(v) for v in r[1:]] for r in rows]
    widths = [max(len(str(c[i])) for c in cells) for i in range(len(header))]
    for c in cells:
        print('  '.join([str(c[0]).ljust(widths[0])] + [str(v).rjust(w) for v, w in zip(c[1:], widths[1:])]))


def day_window(since: str, until: str) -> tuple[datetime, datetime]:
    start, end = parse_when(since), parse_when(until)
    if end <= start:
        raise click.BadParameter(f'empty window: {iso_z(start)} → {iso_z(end)}')
    return start, end


@group(context_settings={'help_option_names': ['-h', '--help']})
@option('-a', '--account', default=HCCS_ACCOUNT, show_default=True, help='Cloudflare account id.')
@option('-j', '--json', 'as_json', is_flag=True, help='Print one JSON object per row instead of a table.')
@pass_context
def cli(ctx, account, as_json):
    """Cloudflare (and avail-Lambda) usage for ctbk, per day."""
    ctx.obj = {'account': account, 'json': as_json}


R2_DAILY_Q = """
query($account: String!, $start: Time!, $end: Time!, $bucket: String!) {
  viewer { accounts(filter: {accountTag: $account}) {
    rows: r2OperationsAdaptiveGroups(limit: 5000, filter: {datetime_geq: $start, datetime_lt: $end, bucketName: $bucket}, orderBy: [date_ASC]) {
      sum { requests }
      dimensions { date actionType responseStatusCode }
    }
  } }
}
"""


@cli.command('r2-daily')
@option('-b', '--bucket', default='ctbk', show_default=True, help='R2 bucket.')
@option('-s', '--since', default='-7d', show_default=True, help='Window start.')
@option('-u', '--until', default='now', show_default=True, help='Window end (exclusive).')
@pass_context
def r2_daily(ctx, bucket, since, until):
    """R2 operations per UTC day: Class A (LIST, PUT, other), Class B (GET, HEAD, HEAD 404, other), free (DELETE…).

    Counts are the analytics' sampled estimates (`r2OperationsAdaptiveGroups`), all response codes included.
    """
    start, end = day_window(since, until)
    err(f'r2-daily: bucket {bucket}, {iso_z(start)} → {iso_z(end)}')
    acc = gql(R2_DAILY_Q, {'start': iso_z(start), 'end': iso_z(end), 'bucket': bucket}, ctx.obj['account'])
    days = defaultdict(lambda: defaultdict(int))
    unknown = set()
    for r in acc['rows']:
        d, n = r['dimensions'], r['sum']['requests']
        action, code, day = d['actionType'], d['responseStatusCode'], d['date']
        row = days[day]
        if action in CLASS_A:
            row['A'] += n
            row['list' if action == 'ListObjects' else 'put' if action == 'PutObject' else 'A_other'] += n
        elif action in CLASS_B:
            row['B'] += n
            if action == 'GetObject':
                row['get'] += n
                if code == 404:
                    row['get404'] += n
            elif action == 'HeadObject':
                row['head'] += n
                if code == 404:
                    row['head404'] += n
            else:
                row['B_other'] += n
        elif action in FREE:
            row['free'] += n
        else:
            unknown.add(action)
            row['unclassified'] += n
    if unknown:
        err(f'r2-daily: unclassified actions (counted in "unclassified"): {", ".join(sorted(unknown))}')
    cols = ['A', 'list', 'put', 'A_other', 'B', 'get', 'get404', 'head', 'head404', 'B_other', 'free', 'unclassified']
    header = ['date', 'classA', 'list', 'put', 'A-other', 'classB', 'get', 'get404', 'head', 'head404', 'B-other', 'free', '?']
    print_table(header, [[day] + [days[day][c] for c in cols] for day in sorted(days)], ctx.obj['json'])
    if end.date() > start.date() and end != end.replace(hour=0, minute=0, second=0, microsecond=0):
        err(f'r2-daily: last row ({end.date()}) is a partial day')


R2_OBJECTS_Q = """
query($account: String!, $start: Time!, $end: Time!, $bucket: String!, $action: String!) {
  viewer { accounts(filter: {accountTag: $account}) {
    rows: r2OperationsAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_lt: $end, bucketName: $bucket, actionType: $action}, orderBy: [sum_requests_DESC]) {
      sum { requests }
      dimensions { objectName responseStatusCode }
    }
  } }
}
"""


@cli.command('r2-objects')
@option('-A', '--action', default='HeadObject', show_default=True, help='actionType, e.g. ListObjects, PutObject, HeadObject.')
@option('-b', '--bucket', default='ctbk', show_default=True, help='R2 bucket.')
@option('-c', '--code', type=int, help='Only this response status code (e.g. 404).')
@option('-n', '--limit', default=30, show_default=True, help='Top N keys to print.')
@option('-p', '--prefix-depth', type=int, help='Group keys by their first N `/`-separated segments.')
@option('-s', '--since', default='-1d', show_default=True, help='Window start.')
@option('-u', '--until', default='now', show_default=True, help='Window end (exclusive).')
@pass_context
def r2_objects(ctx, action, bucket, code, limit, prefix_depth, since, until):
    """Top objects (or key prefixes) for one R2 action over a window. Sampled; keep windows ≤ a day."""
    start, end = day_window(since, until)
    acc = gql(R2_OBJECTS_Q, {'start': iso_z(start), 'end': iso_z(end), 'bucket': bucket, 'action': action}, ctx.obj['account'])
    counts = defaultdict(int)
    total = 0
    for r in acc['rows']:
        d = r['dimensions']
        if code is not None and d['responseStatusCode'] != code:
            continue
        key = d['objectName'] or ''
        if prefix_depth:
            key = '/'.join(key.split('/')[:prefix_depth])
        counts[(key, d['responseStatusCode'])] += r['sum']['requests']
        total += r['sum']['requests']
    err(f'r2-objects: {action} {bucket} {iso_z(start)} → {iso_z(end)}: {total:,} requests, {len(counts):,} keys/prefixes')
    top = sorted(counts.items(), key=lambda kv: -kv[1])[:limit]
    print_table(['key', 'code', 'requests'], [[k, c, n] for (k, c), n in top], ctx.obj['json'])


D1_DAILY_Q = """
query($account: String!, $start: Time!, $end: Time!, $db: String!) {
  viewer { accounts(filter: {accountTag: $account}) {
    rows: d1AnalyticsAdaptiveGroups(limit: 1000, filter: {datetime_geq: $start, datetime_lt: $end, databaseId: $db}, orderBy: [date_ASC]) {
      sum { readQueries writeQueries rowsRead rowsWritten }
      dimensions { date }
    }
  } }
}
"""


@cli.command('d1-daily')
@option('-d', '--database', default=CTBK_GBFS_DB, show_default=True, help='D1 database id (default: ctbk-gbfs).')
@option('-s', '--since', default='-7d', show_default=True, help='Window start.')
@option('-u', '--until', default='now', show_default=True, help='Window end (exclusive).')
@pass_context
def d1_daily(ctx, database, since, until):
    """D1 read / write queries and rows read / written per UTC day."""
    start, end = day_window(since, until)
    err(f'd1-daily: {database}, {iso_z(start)} → {iso_z(end)}')
    acc = gql(D1_DAILY_Q, {'start': iso_z(start), 'end': iso_z(end), 'db': database}, ctx.obj['account'])
    rows = [
        [r['dimensions']['date'], r['sum']['readQueries'], r['sum']['writeQueries'], r['sum']['rowsRead'], r['sum']['rowsWritten']]
        for r in acc['rows']
    ]
    print_table(['date', 'readQueries', 'writeQueries', 'rowsRead', 'rowsWritten'], rows, ctx.obj['json'])


D1_MINUTES_Q = """
query($account: String!, $start: Time!, $end: Time!, $db: String!) {
  viewer { accounts(filter: {accountTag: $account}) {
    rows: d1AnalyticsAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_lt: $end, databaseId: $db}, orderBy: [datetimeMinute_ASC]) {
      sum { rowsRead readQueries }
      dimensions { datetimeMinute }
    }
  } }
}
"""


@cli.command('d1-minutes')
@option('-B', '--minute-budget', default=10_000, show_default=True, help='Flag non-:00 minutes reading more than this.')
@option('-d', '--database', default=CTBK_GBFS_DB, show_default=True, help='D1 database id (default: ctbk-gbfs).')
@option('-H', '--hour-budget', default=300_000, show_default=True, help='Flag :00 minutes reading more than this.')
@option('-n', '--limit', default=10, show_default=True, help='Print the N heaviest minutes.')
@option('-s', '--since', default='-1d', show_default=True, help='Window start (≤ ~7 days: 10k minutes per query).')
@option('-u', '--until', default='now', show_default=True, help='Window end (exclusive).')
@pass_context
def d1_minutes(ctx, minute_budget, database, hour_budget, limit, since, until):
    """Rows read per minute: percentiles for :00 vs other minutes, and the heaviest minutes.

    A minute's total is the cron tick plus every request in that minute, so it bounds both from above: a window with no
    minute over the `tk-cfw` budgets (10k a tick, 300k at :00, 50k a request) had no over-budget tick or request.
    """
    start, end = day_window(since, until)
    acc = gql(D1_MINUTES_Q, {'start': iso_z(start), 'end': iso_z(end), 'db': database}, ctx.obj['account'])
    mins = [(r['dimensions']['datetimeMinute'], r['sum']['rowsRead'], r['sum']['readQueries']) for r in acc['rows']]
    err(f'd1-minutes: {database} {iso_z(start)} → {iso_z(end)}: {len(mins):,} minutes with reads')
    rows = []
    for label, sel, budget in (('minute :00', lambda m: m[0][14:16] == '00', hour_budget), ('other minutes', lambda m: m[0][14:16] != '00', minute_budget)):
        xs = sorted(m[1] for m in mins if sel(m))
        if not xs:
            continue
        over = sum(1 for x in xs if x > budget)
        rows.append([label, len(xs), int(median(xs)), int(pct(xs, 95)), int(pct(xs, 99)), xs[-1], budget, over])
    print_table(['minutes', 'n', 'p50', 'p95', 'p99', 'max', 'budget', 'over'], rows, ctx.obj['json'])
    if limit and not ctx.obj['json']:
        print()
        print_table(['minute', 'rowsRead', 'readQueries'], [list(m) for m in sorted(mins, key=lambda m: -m[1])[:limit]], False)


D1_QUERIES_Q = """
query($account: String!, $start: Time!, $end: Time!, $db: String!, $limit: Int!) {
  viewer { accounts(filter: {accountTag: $account}) {
    rows: d1QueriesAdaptiveGroups(limit: $limit, filter: {datetime_geq: $start, datetime_lt: $end, databaseId: $db}, orderBy: [ORDER]) {
      count
      sum { rowsRead rowsWritten }
      dimensions { query }
    }
  } }
}
"""


@cli.command('d1-queries')
@option('-d', '--database', default=CTBK_GBFS_DB, show_default=True, help='D1 database id (default: ctbk-gbfs).')
@option('-n', '--limit', default=15, show_default=True, help='Top N statements.')
@option('-s', '--since', default='-1d', show_default=True, help='Window start.')
@option('-u', '--until', default='now', show_default=True, help='Window end (exclusive).')
@option('-w', '--width', default=110, show_default=True, help='Truncate SQL to this many characters (0: no limit).')
@option('-W', '--by-written', is_flag=True, help='Rank by rows written instead of rows read.')
@pass_context
def d1_queries(ctx, database, limit, since, until, width, by_written):
    """Top D1 statements by rows read (or written) over a window."""
    start, end = day_window(since, until)
    query = D1_QUERIES_Q.replace('ORDER', 'sum_rowsWritten_DESC' if by_written else 'sum_rowsRead_DESC')
    acc = gql(query, {'start': iso_z(start), 'end': iso_z(end), 'db': database, 'limit': limit}, ctx.obj['account'])
    rows = []
    for r in acc['rows']:
        sql = ' '.join(r['dimensions']['query'].split())
        rows.append([r['sum']['rowsRead'], r['count'], r['sum']['rowsWritten'], sql[:width] if width else sql])
    # SQL last so the numbers align.
    if ctx.obj['json']:
        print_table(['rowsRead', 'count', 'rowsWritten', 'sql'], rows, True)
    else:
        for n, c, w, sql in rows:
            print(f'{n:>13,}  {c:>8,}  {w:>9,}  {sql}')


@cli.command('rows-read')
@option('-n', '--repeat', default=1, show_default=True, help='Requests per URL.')
@argument('urls', nargs=-1, required=True)
def rows_read(repeat, urls):
    """GET each URL and print status, time and its `X-D1-Rows-Read` header (no token needed)."""
    print(f'{"status":>6}  {"ms":>6}  {"rows":>8}  {"cache":<7}  url')
    for url in urls:
        for _ in range(repeat):
            t0 = time.monotonic()
            r = requests.get(url, timeout=60, headers={'Cache-Control': 'no-cache'})
            ms = (time.monotonic() - t0) * 1000
            rows = r.headers.get(ROWS_READ_HEADER, '-')
            cache = r.headers.get('cf-cache-status') or r.headers.get('x-cache') or '-'
            print(f'{r.status_code:>6}  {ms:>6.0f}  {rows:>8}  {cache:<7}  {url}')


@cli.command('logs')
@option('-f', '--full', is_flag=True, help="Also print each event's logged payload (`source`), e.g. the over-budget report's path, query string, rows read and per-query counts.")
@option('-l', '--limit', default=100, show_default=True, help='Max events.')
@option('-N', '--needle', default='d1 rows read over budget', show_default=True, help='Substring to search for.')
@option('-s', '--since', default='-1d', show_default=True, help='Window start.')
@option('-S', '--script', default='ctbk-gbfs-api', show_default=True, help='Worker script name.')
@option('-u', '--until', default='now', show_default=True, help='Window end.')
@pass_context
def logs(ctx, full, limit, needle, since, script, until):
    """Workers Logs events containing NEEDLE (Workers Observability telemetry API; the token needs Observability Read)."""
    start, end = day_window(since, until)
    body = {
        'queryId': 'cf-usage-logs',
        'timeframe': {'from': int(start.timestamp() * 1000), 'to': int(end.timestamp() * 1000)},
        'view': 'events',
        'limit': limit,
        'parameters': {
            'datasets': ['cloudflare-workers'],
            'filters': [{'key': '$metadata.service', 'operation': 'eq', 'type': 'string', 'value': script}],
            'needle': {'value': needle, 'isRegex': False, 'matchCase': False},
        },
    }
    r = requests.post(
        f'{API}/accounts/{ctx.obj["account"]}/workers/observability/telemetry/query',
        headers={'Authorization': f'Bearer {token()}', 'Content-Type': 'application/json'},
        json=body,
        timeout=60,
    )
    if r.status_code != 200:
        raise click.ClickException(f'telemetry query: HTTP {r.status_code}: {r.text[:800]}')
    res = r.json().get('result') or {}
    events = ((res.get('events') or {}).get('events')) or []
    err(f'logs: {script} {iso_z(start)} → {iso_z(end)} needle={needle!r}: {len(events)} events')
    for e in events:
        md = e.get('$metadata') or {}
        ts = e.get('timestamp') or md.get('timestamp')
        when = datetime.fromtimestamp(ts / 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') if isinstance(ts, (int, float)) else ts
        out = {'when': when, 'message': md.get('message'), 'trigger': md.get('trigger'), 'level': md.get('level')}
        if full:
            out['source'] = e.get('source')
        print(json.dumps(out))


REPORT_RE = re.compile(
    r'REPORT RequestId: (?P<rid>\S+)\s+Duration: (?P<dur>[\d.]+) ms\s+Billed Duration: (?P<billed>[\d.]+) ms\s+'
    r'Memory Size: (?P<mem>\d+) MB\s+Max Memory Used: (?P<used>\d+) MB(?:\s+Init Duration: (?P<init>[\d.]+) ms)?'
    r'(?:\s+Status: (?P<status>\w+))?'
)
INIT_REPORT_RE = re.compile(r'INIT_REPORT Init Duration: (?P<init>[\d.]+) ms\s+Phase: (?P<phase>\w+)\s+Status: (?P<status>\w+)')


def pct(xs: list[float], p: int) -> float:
    if len(xs) < 2:
        return xs[0] if xs else 0
    return quantiles(xs, n=100, method='inclusive')[p - 1]


@cli.command('lambda')
@option('-b', '--boundary', help='Split before/after this time (e.g. an image deploy) instead of by day.')
@option('-f', '--function', 'function', default='ctbk-avail-cascade-v5', show_default=True, help='Lambda function name.')
@option('-i', '--inits', is_flag=True, help='Also print each cold start (Init Duration) and INIT_REPORT line.')
@option('-P', '--profile', default='h', show_default=True, help='AWS profile.')
@option('-r', '--region', default='us-east-1', show_default=True, help='AWS region.')
@option('-s', '--since', default='-3d', show_default=True, help='Window start.')
@option('-u', '--until', default='now', show_default=True, help='Window end.')
@pass_context
def lambda_(ctx, boundary, function, inits, profile, region, since, until):
    """Duration / memory / cold-start summary from a Lambda's CloudWatch `REPORT` lines (read-only)."""
    import boto3

    start, end = day_window(since, until)
    logs_client = boto3.Session(profile_name=profile, region_name=region).client('logs')
    group_name = f'/aws/lambda/{function}'
    err(f'lambda: {group_name} {iso_z(start)} → {iso_z(end)}')
    reports, init_reports = [], []
    kw = dict(
        logGroupName=group_name,
        startTime=int(start.timestamp() * 1000),
        endTime=int(end.timestamp() * 1000),
        filterPattern='?REPORT ?INIT_REPORT',
    )
    for page in logs_client.get_paginator('filter_log_events').paginate(**kw):
        for e in page['events']:
            msg = e['message']
            when = datetime.fromtimestamp(e['timestamp'] / 1000, timezone.utc)
            if m := INIT_REPORT_RE.search(msg):
                init_reports.append((when, float(m['init']), m['phase'], m['status']))
            elif m := REPORT_RE.search(msg):
                reports.append({
                    'when': when, 'dur': float(m['dur']), 'used': int(m['used']), 'mem': int(m['mem']),
                    'init': float(m['init']) if m['init'] else None, 'status': m['status'],
                })
    err(f'lambda: {len(reports)} REPORT, {len(init_reports)} INIT_REPORT lines')
    bound = parse_when(boundary) if boundary else None

    def bucket_of(when: datetime) -> str:
        if bound:
            return f'before {iso_z(bound)}' if when < bound else f'after {iso_z(bound)}'
        return when.date().isoformat()

    groups = defaultdict(list)
    for rep in reports:
        groups[bucket_of(rep['when'])].append(rep)
    rows = []
    for key in sorted(groups, key=lambda k: (not k.startswith('before'), k)):
        g = groups[key]
        durs = sorted(r['dur'] / 1000 for r in g)
        used = [r['used'] for r in g]
        cold = [r['init'] / 1000 for r in g if r['init'] is not None]
        rows.append([
            key, len(g), f'{median(durs):.1f}', f'{pct(durs, 95):.1f}', f'{max(durs):.1f}',
            f'{median(used):,.0f}', f'{max(used):,}', len(cold),
            f'{median(cold):.2f}' if cold else '-', f'{max(cold):.2f}' if cold else '-',
            sum(1 for r in g if r['status'] and r['status'] != 'success'),
        ])
    header = ['window', 'invokes', 'p50 s', 'p95 s', 'max s', 'p50 MB', 'max MB', 'colds', 'init p50 s', 'init max s', 'bad status']
    print_table(header, rows, ctx.obj['json'])
    timeouts = [i for i in init_reports if i[3] != 'success']
    if timeouts:
        err(f'lambda: {len(timeouts)} INIT_REPORT(s) not successful (first: {iso_z(timeouts[0][0])} {timeouts[0][3]} after {timeouts[0][1] / 1000:.1f}s); -i lists them')
    if inits:
        print()
        for rep in reports:
            if rep['init'] is not None:
                print(f'{iso_z(rep["when"])}  REPORT init {rep["init"] / 1000:.2f}s  dur {rep["dur"] / 1000:.1f}s  used {rep["used"]} MB  status {rep["status"] or "-"}')
        for when, init, phase, status in init_reports:
            print(f'{iso_z(when)}  INIT_REPORT init {init / 1000:.2f}s  phase {phase}  status {status}')


if __name__ == '__main__':
    cli()
