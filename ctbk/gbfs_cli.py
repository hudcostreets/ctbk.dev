"""`ctbk gbfs …` — operational tooling for the GBFS pipeline.

Subcommands wrap the recurring wrangler-d1-then-parse and cascade-tick-
then-parse patterns that used to live as inline heredocs in each
diagnostic session. See `~/c/hccs/ctbk` audit note (2026-07).

Groups (subcommands add here as they're needed):
- `ctbk gbfs d1 shards` — pyramid_shards summary (tier × shard_dur).
- `ctbk gbfs cascade tick <t>` — trigger dev/prod `/avail3?t=…` and
  tabulate the WriteResult breakdown.
"""
from __future__ import annotations

import json
import re
import os
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Sequence
from datetime import datetime, timedelta, timezone
from pathlib import Path

import click
from click import argument, group, option
from utz import err
from urllib import request as _urlrequest
from urllib.error import HTTPError, URLError

from ctbk.cli.base import ctbk

# Repo-root-relative default: wrangler binary lives inside the api worker's
# node_modules. Overridable per-invocation for other bindings (e.g. cascade).
DEFAULT_WRANGLER_CWD = Path(__file__).resolve().parent.parent / 'gbfs' / 'api'
DEFAULT_DB = 'ctbk-gbfs'

# Ladder order for tier sort (finest → coarsest). Matches the avail-v3
# pyramid config; anything unknown sorts last, alphabetically.
TIER_ORDER = ['1m', '2m', '3m', '5m', '10m', '15m', '30m', '1h', '2h', '3h', '6h', '12h', '1d', '3d', '7d']

# Duration → minutes for shard_dur ordering within a tier row group.
_UNIT_MIN = {'min': 1, 'h': 60, 'd': 60 * 24, 'mo': 60 * 24 * 30, 'y': 60 * 24 * 365}


def _dur_min(s: str) -> int:
	"""Sort key for shard_dur. `5min`, `1h`, `2d`, `1mo`, `1y`, `120y`."""
	import re
	m = re.match(r'^(\d+)([a-z]+)$', s)
	if not m:
		return 10**9
	n, unit = int(m.group(1)), m.group(2)
	return n * _UNIT_MIN.get(unit, 10**9)


def _tier_key(t: str) -> tuple[int, str]:
	try:
		return (TIER_ORDER.index(t), t)
	except ValueError:
		return (len(TIER_ORDER), t)


def _run_wrangler_d1(sql: str, *, db: str, wrangler_cwd: Path) -> list[dict]:
	"""The first result set's `results` list (`_wrangler_d1_sets`)."""
	return _wrangler_d1_sets(sql, db=db, wrangler_cwd=wrangler_cwd)[0]['results']


def _wrangler_d1_sets(sql: str, *, db: str, wrangler_cwd: Path) -> list[dict]:
	"""Shell out to `wrangler d1 execute --remote --json` and return its
	result sets (one per statement: `results` + `meta`). Uses `npx
	--no-install` so the worker's own wrangler pin is used (no
	global-install drift)."""
	if not wrangler_cwd.is_dir():
		raise click.ClickException(f'wrangler cwd not found: {wrangler_cwd}')
	proc = subprocess.run(
		['npx', '--no-install', 'wrangler', 'd1', 'execute', db, '--remote', '--command', sql, '--json'],
		cwd=str(wrangler_cwd),
		capture_output=True,
		text=True,
	)
	if proc.returncode != 0:
		msg = proc.stderr.strip() or proc.stdout.strip() or '(no output)'
		raise click.ClickException(f'wrangler d1 execute failed (exit {proc.returncode}): {msg}')
	try:
		data = json.loads(proc.stdout)
	except json.JSONDecodeError as e:
		# wrangler occasionally prefixes JSON with a banner; try to skip to the first `[`.
		idx = proc.stdout.find('[')
		if idx < 0:
			raise click.ClickException(f'unparseable wrangler output: {e}\n{proc.stdout[:500]}') from e
		data = json.loads(proc.stdout[idx:])
	return data


@ctbk.group('gbfs', help='GBFS pipeline ops: D1 queries, cascade ticks, R2 checks, health.')
def gbfs() -> None:
	pass


@gbfs.group('d1', help='D1 (SQLite-on-Workers) queries against the ctbk-gbfs database.')
def gbfs_d1() -> None:
	pass


@gbfs_d1.command('drop', help='Retire pyramids from the registry: delete their `pyramid_shards` rows in chunks, then (once none remain) their `pyramid_watermarks` + RG-manifest rows. Via the api worker\'s registry proxy (`drop` op, D1 binding); the worker refuses live (watched) pyramids. Dry run unless `-y`. R2 shards are untouched. Billed as row writes (~2× rows, index).')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to run the drop on (shared D1).')
@option('-p', '--pyramid', 'pyramids', multiple=True, required=True, help='Pyramid name (repeatable).')
@option('-y', '--yes', is_flag=True, help='Actually delete (default: report row counts only).')
def gbfs_d1_drop(env_name: str, pyramids: tuple[str, ...], yes: bool) -> None:
	for pyramid in pyramids:
		deleted = 0
		while True:
			r = _registry_post(env_name, {'op': 'drop', 'pyramid': pyramid, 'dry_run': not yes, 'limit': 5000})
			deleted += r['deleted']
			if not yes:
				err(f'{pyramid}: {r["remaining"]} registry rows (dry run; pass -y to delete)')
				break
			err(f'{pyramid}: deleted {deleted}, {r["remaining"]} remain')
			if r.get('cleared'):
				break


_READ_ONLY_SQL = re.compile(r'^\s*(SELECT|WITH|EXPLAIN|PRAGMA)\b', re.IGNORECASE)


@gbfs_d1.command('query', help='Run SQL against the D1 database; each result row prints to stdout as a JSON line, each statement\'s rows read/written to stderr. Reads only (`SELECT` / `WITH` / `EXPLAIN` / `PRAGMA` statements) unless `-w`.')
@option('-C', '--wrangler-cwd', 'wrangler_cwd', default=str(DEFAULT_WRANGLER_CWD), show_default=True, help='Directory containing a `wrangler` binary (in `node_modules/.bin`).')
@option('-D', '--db', default=DEFAULT_DB, show_default=True, help='D1 database name.')
@option('-w', '--write', is_flag=True, help='Allow statements that write (billed per row written).')
@argument('sql')
def gbfs_d1_query(wrangler_cwd: str, db: str, write: bool, sql: str) -> None:
	stmts = [st for st in sql.split(';') if st.strip()]
	if not write and not all(_READ_ONLY_SQL.match(st) for st in stmts):
		raise click.ClickException('a statement may write; pass -w to run it')
	for i, rs in enumerate(_wrangler_d1_sets(sql, db=db, wrangler_cwd=Path(wrangler_cwd))):
		for row in rs['results']:
			print(json.dumps(row))
		meta = rs['meta']
		err(f'statement {i + 1}: {len(rs["results"])} rows, {meta.get("rows_read")} read, {meta.get("rows_written")} written')


@gbfs_d1.command('shards', help='Tabulate `pyramid_shards` grouped by (tier, shard_dur).')
@option('-p', '--pyramid', default='avail', show_default=True, help='pyramid name column filter.')
@option('-t', '--tier', default=None, help='Restrict to one tier (e.g. `1m`, `6h`).')
@option('-d', '--shard-dur', 'shard_dur', default=None, help='Restrict to one shard_dur (e.g. `12h`, `1d`).')
@option('-s', '--stale-minutes', type=int, default=None, help='Show only rungs whose latest period_start is older than this many minutes.')
@option('-D', '--db', default=DEFAULT_DB, show_default=True, help='D1 database name.')
@option('-C', '--wrangler-cwd', 'wrangler_cwd', default=str(DEFAULT_WRANGLER_CWD), show_default=True, help='Directory containing a `wrangler` binary (in `node_modules/.bin`).')
def gbfs_d1_shards(
	pyramid: str,
	tier: str | None,
	shard_dur: str | None,
	stale_minutes: int | None,
	db: str,
	wrangler_cwd: str,
) -> None:
	conds = [f"pyramid='{pyramid}'"]
	if tier:
		conds.append(f"tier='{tier}'")
	if shard_dur:
		conds.append(f"shard_dur='{shard_dur}'")
	sql = (
		"SELECT tier, shard_dur, COUNT(*) AS n, "
		"MIN(period_start) AS earliest_ms, MAX(period_start) AS latest_ms "
		"FROM pyramid_shards "
		f"WHERE {' AND '.join(conds)} "
		"GROUP BY tier, shard_dur "
		"ORDER BY tier, shard_dur;"
	)
	rows = _run_wrangler_d1(sql, db=db, wrangler_cwd=Path(wrangler_cwd))
	rows.sort(key=lambda r: (_tier_key(r['tier']), _dur_min(r['shard_dur'])))

	now = datetime.now(tz=timezone.utc)
	def _fmt(ms: int | None) -> tuple[str, float | None]:
		if ms is None:
			return '(none)', None
		dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
		age_min = (now - dt).total_seconds() / 60
		return dt.strftime('%Y-%m-%d %H:%M'), age_min

	# Apply staleness filter (post-query so we can compute against `now`).
	if stale_minutes is not None:
		rows = [r for r in rows if r['latest_ms'] is not None and (now - datetime.fromtimestamp(r['latest_ms'] / 1000, tz=timezone.utc)).total_seconds() / 60 > stale_minutes]

	if not rows:
		print('(no rows)')
		return

	print(f'{"tier":>4} {"shard_dur":>10} {"n":>7}  {"earliest":>16}  {"latest":>16}  age')
	for r in rows:
		earliest, _ = _fmt(r['earliest_ms'])
		latest, age = _fmt(r['latest_ms'])
		if age is None:
			age_str = ''
		elif age < 60:
			age_str = f'{age:.0f}m old'
		elif age < 60 * 24:
			age_str = f'{age / 60:.1f}h old'
		else:
			age_str = f'{age / (60 * 24):.1f}d old'
		print(f'{r["tier"]:>4} {r["shard_dur"]:>10} {r["n"]:>7}  {earliest:>16}  {latest:>16}  {age_str}')


# ─── RG manifest (specs/rg-manifest.md) ─────────────────────────────

MANIFEST_PYRAMIDS = ('rides-start', 'rides-end')


def _registry_post(env_name: str, body: dict) -> dict:
	"""POST a registry-proxy op to the api worker (Bearer
	`CTBK_REGISTRY_SECRET`). All D1 access happens worker-side via the
	binding — the truthful side of the 2026-07-28 REST split-brain."""
	import urllib.request
	secret = os.environ.get('CTBK_REGISTRY_SECRET')
	if not secret:
		raise click.ClickException('CTBK_REGISTRY_SECRET not set. `source .envrc`.')
	from urllib.error import HTTPError
	last: Exception | None = None
	# CF edge occasionally 403s bursty urllib POST loops (bot scoring) —
	# observed on the first backfill run; EB-retry through it.
	for attempt in range(4):
		if attempt:
			time.sleep(2 ** attempt)
		req = urllib.request.Request(
			f'{API_URLS[env_name]}/api/registry',
			data=json.dumps(body).encode(),
			headers={
				'Authorization': f'Bearer {secret}',
				'Content-Type': 'application/json',
				'User-Agent': 'ctbk-gbfs-cli/1.0',
			},
		)
		try:
			with urllib.request.urlopen(req, timeout=120) as resp:
				return json.loads(resp.read())
		except HTTPError as e:
			if e.code not in (403, 429, 500, 502, 503):
				raise
			detail = e.read().decode(errors='replace')[:500]
			last = f'{e} — {detail}' if detail else e
			err(f'  registry {body.get("op")}: HTTP {e.code}{f" ({detail})" if detail else ""}, retrying ({attempt + 1}/4)')
		except (ConnectionResetError, TimeoutError, OSError) as e:
			# Long sequential loops occasionally get connection resets
			# (each urllib call opens a fresh connection; CF edge churn).
			last = e
			err(f'  registry {body.get("op")}: {type(e).__name__}, retrying ({attempt + 1}/4)')
	raise click.ClickException(f'registry {body.get("op")}: {last}')


_ENV_OPT = dict(type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to run on (shared D1, but the op must be deployed there).')


@gbfs.group('rgi', help='Row-group index (pyrmts `D1RowGroupIndex`, `gbfs/api/src/rg_index.ts`): one D1 row per row group of each big shard, so serving skips its footer. Replaces `ctbk gbfs manifest`. Via the api worker\'s registry proxy (`rgi_*` ops, D1 binding).')
def gbfs_rgi() -> None:
	pass


@gbfs_rgi.command('schema', help='Create the index\'s three tables (`CREATE TABLE IF NOT EXISTS`, so idempotent; `gbfs/d1/schema.sql`).')
@option('-e', '--env', 'env_name', **_ENV_OPT)
def gbfs_rgi_schema(env_name: str) -> None:
	print(json.dumps(_registry_post(env_name, {'op': 'rgi_schema'})))


def _rgi_fill_keys(env_name: str, keys: Sequence[str]) -> None:
	"""One `rgi_fill` per key, a JSON line each on stdout and progress on stderr; raises if any failed."""
	failed = 0
	for i, key in enumerate(keys, 1):
		r = _registry_post(env_name, {'op': 'rgi_fill', 'key': key})
		print(json.dumps(r), flush=True)
		indexed = r.get('indexed')
		state = 'ERROR' if 'error' in r else 'gone' if r.get('gone') else f'{indexed["n_rgs"]} rgs' if indexed else 'skipped'
		err(f'[{i}/{len(keys)}] {key}: {state} ({r["ms"]}ms)')
		failed += 'error' in r
	if failed:
		raise click.ClickException(f'{failed}/{len(keys)} fills failed')


@gbfs_rgi.command('fill', help='Index shards, one per call: the worker reads the footer and writes its row groups in one D1 batch. Shards under 512 row groups are skipped (`indexed: null`), except `rides/` ones. Prints one JSON line per key; exits 1 if any fill failed (D1\'s error in `error`). Billed ~1 row write per row group.')
@option('-e', '--env', 'env_name', **_ENV_OPT)
@argument('keys', nargs=-1, required=True)
def gbfs_rgi_fill(env_name: str, keys: tuple[str, ...]) -> None:
	_rgi_fill_keys(env_name, keys)


@gbfs_rgi.command('backfill', help='Index every registered shard of the given pyramids that the index lacks (`rgi_pending`), one `rgi_fill` each, so their first requests skip the footer path. For pyramids whose every shard is indexed (rides; avail shards under the fill floor would stay pending). Rerunning resumes. Output as `fill`.')
@option('-e', '--env', 'env_name', **_ENV_OPT)
@option('-n', '--dry-run', is_flag=True, help='Print the pending keys; fill nothing.')
@option('-p', '--pyramid', 'pyramids', multiple=True, required=True, help='Pyramid name (repeatable), e.g. `rides-start`.')
def gbfs_rgi_backfill(env_name: str, dry_run: bool, pyramids: tuple[str, ...]) -> None:
	keys = _registry_post(env_name, {'op': 'rgi_pending', 'pyramids': list(pyramids)})['keys']
	err(f'{len(keys)} keys pending')
	if dry_run:
		for key in keys:
			print(key)
		return
	_rgi_fill_keys(env_name, keys)


@gbfs_rgi.command('prune', help='Drop index entries of keys no `pyramid_shards` row references (superseded content-hashed shards, dropped pyramids), `-l` keys per call until none remain, then unreferenced schemas.')
@option('-e', '--env', 'env_name', **_ENV_OPT)
@option('-l', '--limit', type=int, default=25, show_default=True, help='Keys per call.')
def gbfs_rgi_prune(env_name: str, limit: int) -> None:
	total = 0
	while True:
		pruned = _registry_post(env_name, {'op': 'rgi_prune', 'limit': limit})['pruned']
		for key in pruned:
			print(key)
		total += len(pruned)
		if len(pruned) < limit:
			break
	err(f'pruned {total} keys')


@gbfs_rgi.command('status', help='Indexed shards and row groups per top-level key prefix.')
@option('-e', '--env', 'env_name', **_ENV_OPT)
def gbfs_rgi_status(env_name: str) -> None:
	for row in _registry_post(env_name, {'op': 'rgi_status'})['prefixes']:
		print(f'{row["prefix"]}: {row["files"]} shards, {row["row_groups"]} row groups')


@gbfs.group('manifest', help='RG manifest: D1 row-group index for parquet pyramid serving (`specs/rg-manifest.md`).')
def gbfs_manifest() -> None:
	pass


@gbfs_manifest.command('status', help='Fill coverage per pyramid: registered keys vs completed fills (+ stale fills whose shard was re-registered).')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to query (shared D1, but ops must be deployed there).')
@option('-p', '--pyramid', 'pyramids', multiple=True, help=f'Pyramid name (repeatable) [default: {", ".join(MANIFEST_PYRAMIDS)}].')
@option('-v', '--verbose', is_flag=True, help='List unfilled/stale keys.')
def gbfs_manifest_status(env_name: str, pyramids: tuple[str, ...], verbose: bool) -> None:
	for pyramid in pyramids or MANIFEST_PYRAMIDS:
		s = _registry_post(env_name, {'op': 'manifest_status', 'pyramid': pyramid})
		print(f'{pyramid}: {s["filled"]}/{s["registered"]} filled, {len(s["stale"])} stale, {len(s["unfilled"])} unfilled')
		if verbose:
			for k in s['stale']:
				print(f'  stale: {k}')
			for k in s['unfilled']:
				print(f'  unfilled: {k}')


@gbfs_manifest.command('prune', help='Delete RG-manifest rows (`rg_manifest` + `rg_manifest_fills`) for keys no `pyramid_shards` row references — superseded blobs under a content-hashed keyTemplate (each rewrite is a new key, so its old key\'s RG rows are orphaned; legacy in-place rewrites replaced them by PK). Via the api worker\'s registry proxy (`manifest_prune`, D1 binding), 25 keys per call; `-D` uses D1 REST instead (needs a D1-write `CLOUDFLARE_API_TOKEN`). Billed as row writes (~2× rows, index).')
@option('-D', '--d1-rest', is_flag=True, help='Delete via D1 REST, not the worker proxy.')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to run the prune on (shared D1).')
@option('-n', '--dry-run', is_flag=True, help='List orphan keys + RG-row counts; delete nothing.')
@option('-p', '--pyramid', 'pyramids', multiple=True, required=True, help='Pyramid name (repeatable).')
def gbfs_manifest_prune(d1_rest: bool, env_name: str, dry_run: bool, pyramids: tuple[str, ...]) -> None:
	total_keys = total_rgs = 0
	for pyramid in pyramids:
		if d1_rest:
			n_keys, n_rgs = _prune_d1_rest(pyramid, dry_run)
		else:
			n_keys = n_rgs = 0
			while True:
				# A dry run lists every orphan in one call (nothing is deleted).
				# 5 keys/call: a large rides shard has ~2.7k RG rows, and each call's
				# deletes run as one D1 transaction inside a Worker request.
				body = {'op': 'manifest_prune', 'pyramid': pyramid, 'dry_run': dry_run, 'limit': 5}
				if dry_run:
					body['limit'] = 1_000_000
				r = _registry_post(env_name, body)
				n_keys += len(r['keys'])
				n_rgs += r['rgs']
				if dry_run:
					for k in r['keys']:
						print(f'  {k}')
					break
				if not r['remaining']:
					break
				err(f'  {pyramid}: pruned {n_keys}, {r["remaining"]} to go')
		err(f'{pyramid}: {"would prune" if dry_run else "pruned"} {n_keys} keys, {n_rgs:,} RG rows')
		total_keys += n_keys
		total_rgs += n_rgs
	err(f'{"would prune" if dry_run else "pruned"} {total_keys} keys, {total_rgs:,} RG rows')


def _prune_d1_rest(pyramid: str, dry_run: bool) -> tuple[int, int]:
	from ctbk.pyramid_cascade.d1_http import d1_query
	os.environ.setdefault('CLOUDFLARE_API_TOKEN', os.environ.get('CF_TOKEN', ''))
	orphans = d1_query(
		'SELECT f.key, f.n_rgs FROM rg_manifest_fills f '
		'LEFT JOIN pyramid_shards s ON s.pyramid = f.pyramid AND s.key = f.key '
		'WHERE f.pyramid = ? AND s.key IS NULL ORDER BY f.key',
		[pyramid],
	)
	for i, r in enumerate(orphans, 1):
		if dry_run:
			print(f'  {r["key"]}  {r["n_rgs"]}')
			continue
		d1_query('DELETE FROM rg_manifest WHERE pyramid = ? AND key = ?', [pyramid, r['key']])
		d1_query('DELETE FROM rg_manifest_fills WHERE pyramid = ? AND key = ?', [pyramid, r['key']])
		if i % 25 == 0 or i == len(orphans):
			err(f'  pruned {i}/{len(orphans)}')
	return len(orphans), sum(r['n_rgs'] for r in orphans)


def _key_shard_bins(key: str) -> int:
	"""Bins per shard, derived from the `<prefix>/{tier}/{shard}/{period}`
	key layout — a cheap client-side proxy for RG count (rows ≈ bins ×
	cells; RGs ≈ rows / rg_size). Unparseable keys → huge (never skip).

	Key-path durations use bare `m` for minutes (`10m/12h/…`), unlike the
	D1 `shard_dur` spellings (`5min`, `1mo`) `_dur_min` handles."""
	import re
	units = {'m': 1, 'min': 1, 'h': 60, 'd': 60 * 24}
	def dur(s: str) -> int | None:
		mm = re.match(r'^(\d+)([a-z]+)$', s)
		if not mm or mm.group(2) not in units:
			return None
		return int(mm.group(1)) * units[mm.group(2)]
	parts = key.split('/')
	if len(parts) < 3:
		return 10**9
	tier_min = dur(parts[-3])
	shard_min = dur(parts[-2])
	if tier_min is None or shard_min is None or tier_min == 0:
		return 10**9
	return shard_min // tier_min


@gbfs_manifest.command('compact', help='Rewrite legacy `rg_manifest.chunk_meta` rows (per-column JSON objects, ~2.3KB/RG) in the compact schema-fingerprinted form (~0.3KB/RG). One key per call via the api worker\'s `manifest_compact` op (PK-prefix reads, compare-and-swap UPDATEs, round-trip-verified); sleeps between calls so serving traffic keeps headroom. Resumable with `-a`. Billed as ~1 row write per converted RG (no indexed column changes).')
@option('-a', '--after', default='', help='Resume after this key (the last `next` printed).')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to run on (shared D1).')
@option('-m', '--max', 'max_keys', type=int, default=None, help='Stop after this many keys (per pyramid).')
@option('-n', '--dry-run', is_flag=True, help='Report what would convert; write nothing.')
@option('-p', '--pyramid', 'pyramids', multiple=True, help='Pyramid name (repeatable) [default: rides-start, rides-end, smg-v1, avail-v6].')
@option('-s', '--sleep', 'sleep_s', type=float, default=2.0, show_default=True, help='Seconds between calls.')
def gbfs_manifest_compact(after: str, env_name: str, max_keys: int | None, dry_run: bool, pyramids: tuple[str, ...], sleep_s: float) -> None:
	totals = dict(keys=0, rgs=0, converted=0, compact=0, unaligned=0, mismatched=0, bytes_before=0, bytes_after=0)
	for pyramid in pyramids or ('rides-start', 'rides-end', 'smg-v1', 'avail-v6'):
		cursor, n = after, 0
		while cursor is not None and (max_keys is None or n < max_keys):
			r = _registry_post(env_name, {'op': 'manifest_compact', 'pyramid': pyramid, 'after': cursor, 'limit': 1, 'dry_run': dry_run})
			if not r['keys']:
				break
			n += 1
			for k in totals:
				totals[k] += len(r['keys']) if k == 'keys' else r[k]
			err(f'{pyramid} {r["keys"][0]}: {r["converted"]}/{r["rgs"]} converted ({r["compact"]} already compact, {r["unaligned"]} unaligned, {r["mismatched"]} mismatched), {r["bytes_before"] / 1e6:.2f} → {r["bytes_after"] / 1e6:.2f} MB, {r["ms"]}ms')
			cursor = r['next']
			if cursor is not None:
				time.sleep(sleep_s)
	err(f'total: {totals["keys"]} keys, {totals["converted"]}/{totals["rgs"]} RGs converted, {totals["compact"]} already compact, {totals["unaligned"]} unaligned, {totals["mismatched"]} mismatched; chunk_meta {totals["bytes_before"] / 1e9:.3f} → {totals["bytes_after"] / 1e9:.3f} GB')


@gbfs_manifest.command('backfill', help='Fill manifest rows for unfilled/stale shards (worker parses each footer server-side via `manifest_fill`; sequential, idempotent). Keys below `--min-bins` are skipped client-side — small shards\' footers are cheap via the fallback path, and for avail they are exactly the Lambda-churned ones.')
@option('-b', '--min-bins', type=int, default=450, show_default=True, help='Skip keys whose shard/tier duration ratio (bins per shard) is below this — proxy for the worker-side `MIN_FILL_RGS` floor.')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker to run fills on.')
@option('-m', '--max', 'max_keys', type=int, default=None, help='Stop after this many fills.')
@option('-n', '--dry-run', is_flag=True, help='List keys that would fill; no writes.')
@option('-p', '--pyramid', 'pyramids', multiple=True, help=f'Pyramid name (repeatable) [default: {", ".join(MANIFEST_PYRAMIDS)}].')
def gbfs_manifest_backfill(min_bins: int, env_name: str, max_keys: int | None, dry_run: bool, pyramids: tuple[str, ...]) -> None:
	done = 0
	for pyramid in pyramids or MANIFEST_PYRAMIDS:
		s = _registry_post(env_name, {'op': 'manifest_status', 'pyramid': pyramid})
		candidates = s['unfilled'] + s['stale']
		todo = [k for k in candidates if _key_shard_bins(k) >= min_bins]
		err(f'{pyramid}: {len(todo)} to fill ({len(s["unfilled"])} unfilled, {len(s["stale"])} stale, {len(candidates) - len(todo)} below --min-bins {min_bins})')
		for key in todo:
			if max_keys is not None and done >= max_keys:
				err(f'stopping at --max {max_keys}')
				return
			if dry_run:
				print(key)
				continue
			t0 = time.time()
			res = _registry_post(env_name, {'op': 'manifest_fill', 'pyramid': pyramid, 'key': key})
			done += 1
			if res.get('skipped'):
				err(f'  skipped {key}: {res["n_rgs"]} RGs < fill floor')
			else:
				err(f'  filled {key}: {res["n_rgs"]} RGs in {time.time() - t0:.1f}s')
	if not dry_run:
		err(f'{done} keys processed')


# ─── cascade tick ───────────────────────────────────────────────────

# Env → worker URL. Dev is used constantly for smoke tests; prod
# rarely gets curl-triggered but the endpoint exists.
ENV_URLS = {
	'dev':  'https://ctbk-gbfs-cascade-dev.hccs-ctbk.workers.dev',
	'prod': 'https://ctbk-gbfs-cascade.hccs-ctbk.workers.dev',
}


@gbfs.group('cascade', help='Cascade worker: trigger ticks, inspect writes.')
def gbfs_cascade() -> None:
	pass


@gbfs_cascade.command('tick', help='Trigger `/avail3?t=<t>` on the dev (or prod) cascade worker, tabulate WriteResult per rung.')
@argument('tick_time', metavar='TICK_TIME')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='dev', show_default=True)
@option('-t', '--tier', 'tiers', multiple=True, help='Restrict to one or more tiers (repeatable, or comma-separated).')
@option('-d', '--shard-dur', 'shard_durs', multiple=True, help='Restrict to one or more shard_durs (repeatable, or comma-separated).')
@option('-u', '--url', 'base_url', default=None, help='Override the worker URL (default: per --env).')
@option('-l', '--list-all', 'list_all', is_flag=True, help='Show every result line-by-line (status, key, inputs). Supersedes -w.')
@option('-w', '--wrote-detail', is_flag=True, help='Show one line per `wrote` rung (default: only status counts).')
@option('-n', '--dry-run', 'dry_run', is_flag=True, help='Compute rungs + HEAD-check keys, but do not write. Useful for measuring what a tick WOULD do.')
def gbfs_cascade_tick(
	tick_time: str,
	env_name: str,
	tiers: tuple[str, ...],
	shard_durs: tuple[str, ...],
	base_url: str | None,
	list_all: bool,
	wrote_detail: bool,
	dry_run: bool,
) -> None:
	secret = os.environ.get('COMPACTOR_SECRET')
	if not secret:
		raise click.ClickException('COMPACTOR_SECRET not set in env (source .envrc or export it).')
	url_base = base_url or ENV_URLS[env_name]
	# Flatten repeated + comma-separated values.
	def _flat(vs: tuple[str, ...]) -> list[str]:
		out: list[str] = []
		for v in vs:
			out.extend(x.strip() for x in v.split(',') if x.strip())
		return out
	params = [f't={tick_time}']
	tier_list = _flat(tiers)
	if tier_list:
		params.append('tiers=' + ','.join(tier_list))
	sd_list = _flat(shard_durs)
	if sd_list:
		params.append('shardDurs=' + ','.join(sd_list))
	if dry_run:
		params.append('dryRun=1')
	url = f'{url_base}/avail3?{"&".join(params)}'
	# Cloudflare edge rejects the default Python-urllib UA with error 1010;
	# a plain browser-ish UA passes.
	req = _urlrequest.Request(url, headers={
		'x-compactor-secret': secret,
		'user-agent': 'ctbk-gbfs-cli/1.0',
	})
	try:
		with _urlrequest.urlopen(req, timeout=180) as resp:
			body = resp.read().decode()
	except HTTPError as e:
		body = e.read().decode(errors='replace')
		raise click.ClickException(f'HTTP {e.code}: {body[:200]}')
	except URLError as e:
		raise click.ClickException(f'network error: {e}')
	# The worker returns either JSON on success or plain text on
	# Cloudflare-edge errors (`error code: 1102` for OOM, etc.).
	try:
		obj = json.loads(body)
	except json.JSONDecodeError:
		raise click.ClickException(f'non-JSON response (worker died?): {body.strip()[:300]}')
	results = obj.get('results', [])
	counts = Counter(r['status'] for r in results)
	total = len(results)
	# Post-Phase-C: report includes `totalMissing` (min-cover gap count)
	# and `stoppedReason` ('time' | 'ops') when the tick bailed early.
	tm = obj.get('totalMissing')
	stopped = obj.get('stoppedReason')
	extra = ''
	if tm is not None and tm > total:
		extra += f'  (missing={tm})'
	if stopped:
		extra += f'  (stopped={stopped})'
	print(f'tick={obj.get("tickTime", tick_time)}  ({env_name})  rungs={total}{extra}')
	# Order: canonical → surprising last.
	preferred_order = ['wrote', 'exists', 'too_large', 'no_inputs', 'empty']
	seen: set[str] = set()
	for k in preferred_order:
		if k in counts:
			print(f'  {k:>10}: {counts[k]}')
			seen.add(k)
	for k in sorted(counts):
		if k not in seen:
			print(f'  {k:>10}: {counts[k]}')
	# Detail rows
	def _tag(r: dict) -> str:
		parts = r['key'].split('/')
		return f'{parts[1]}@{parts[2]}/{parts[3].removesuffix(".parquet")}' if len(parts) >= 4 else r['key']
	if list_all:
		# Show every result with inputs + payload (rows/bytes on `wrote`,
		# est on `too_large`, plain for `exists`/`no_inputs`/`empty`).
		for r in results:
			extras = []
			if r.get('inputsPresent') is not None or r.get('inputsExpected') is not None:
				extras.append(f"inputs={r.get('inputsPresent', '?')}/{r.get('inputsExpected', '?')}")
			if r.get('rows') is not None:
				extras.append(f"rows={r['rows']}")
			if r.get('bytes') is not None:
				extras.append(f"bytes={r['bytes']}")
			if r.get('estimatedRows') is not None:
				extras.append(f"est={r['estimatedRows']}")
			suffix = ('  ' + ' '.join(extras)) if extras else ''
			print(f"  {r['status']:>10} /{_tag(r)}{suffix}")
	else:
		if wrote_detail:
			for r in results:
				if r['status'] == 'wrote':
					print(f'  wrote /{_tag(r)}  rows={r.get("rows", "?")}  bytes={r.get("bytes", "?")}')
		# Always show too_large + no_inputs details (diagnostic-relevant).
		for r in results:
			if r['status'] == 'too_large':
				print(f'  too_large /{_tag(r)}  est={r.get("estimatedRows", "?")}  inputs={r.get("inputsPresent", "?")}/{r.get("inputsExpected", "?")}')


@gbfs_cascade.command('gc', help='GC sweep: delete registered shards superseded by a min-cover parent past the grace window.')
@option('-t', '--now', 'now_ts', default=None, help='Reference time (ISO); default = wall clock now.')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='dev', show_default=True)
@option('-T', '--tier', 'tiers', multiple=True, help='Restrict to a tier (repeatable / comma-separated).')
@option('-g', '--grace-minutes', 'grace_minutes', type=int, default=None, help='Skip shards whose period_end + this > now. Default 15.')
@option('-u', '--url', 'base_url', default=None, help='Override the worker URL.')
@option('-n', '--dry-run', 'dry_run', is_flag=True, help='Report eligible + would-delete, no R2/D1 mutations.')
@option('-d', '--deleted-detail', 'deleted_detail', is_flag=True, help='Print one line per deleted shard.')
def gbfs_cascade_gc(
	now_ts: str | None,
	env_name: str,
	tiers: tuple[str, ...],
	grace_minutes: int | None,
	base_url: str | None,
	dry_run: bool,
	deleted_detail: bool,
) -> None:
	secret = os.environ.get('COMPACTOR_SECRET')
	if not secret:
		raise click.ClickException('COMPACTOR_SECRET not set in env.')
	url_base = base_url or ENV_URLS[env_name]
	def _flat(vs: tuple[str, ...]) -> list[str]:
		out: list[str] = []
		for v in vs:
			out.extend(x.strip() for x in v.split(',') if x.strip())
		return out
	params: list[str] = []
	if now_ts:
		params.append(f't={now_ts}')
	tier_list = _flat(tiers)
	if tier_list:
		params.append('tiers=' + ','.join(tier_list))
	if grace_minutes is not None:
		params.append(f'graceMinutes={grace_minutes}')
	if dry_run:
		params.append('dryRun=1')
	url = f'{url_base}/avail3-gc?{"&".join(params)}' if params else f'{url_base}/avail3-gc'
	req = _urlrequest.Request(url, headers={
		'x-compactor-secret': secret,
		'user-agent': 'ctbk-gbfs-cli/1.0',
	})
	try:
		with _urlrequest.urlopen(req, timeout=180) as resp:
			body = resp.read().decode()
	except HTTPError as e:
		body = e.read().decode(errors='replace')
		raise click.ClickException(f'HTTP {e.code}: {body[:200]}')
	except URLError as e:
		raise click.ClickException(f'network error: {e}')
	try:
		obj = json.loads(body)
	except json.JSONDecodeError:
		raise click.ClickException(f'non-JSON response (worker died?): {body.strip()[:300]}')
	total = obj.get('totalEligible', 0)
	deleted = obj.get('deleted', [])
	skipped = obj.get('skipped', [])
	stopped = obj.get('stoppedReason')
	stats = obj.get('stats', {})
	extra = ''
	if stopped:
		extra += f'  (stopped={stopped})'
	print(f'gc t={obj.get("now")}  ({env_name})  eligible={total}  deleted={len(deleted)}  skipped={len(skipped)}{extra}')
	for k, v in sorted(stats.items()):
		print(f'  {k:>18}: {v}')
	if deleted_detail:
		for d in deleted:
			print(f'  deleted /{d["tier"]}@{d["shardDur"]}  key={d["key"]}')


# ─── R2 subgroup ────────────────────────────────────────────────────────
#
# Wraps the recurring `aws s3 ls --endpoint-url https://<acct>.r2...`
# pattern with .envrc-sourced creds. Avoids re-typing the AWS env vars
# and endpoint construction every time we poke at R2 during cascade
# debugging. Uses boto3 directly rather than shelling to `aws` so we can
# format / filter output without spawning a subprocess per call.


@gbfs.group('r2', help='R2 (S3-compat) queries against the ctbk bucket.')
def gbfs_r2() -> None:
	pass


def _use_r2_rw_env() -> None:
	"""Point `R2_*` (what pyrmts storage reads) at the `R2_RW_*` key when
	set: the RO key can't ListObjects, nor GET the non-public prefixes
	(`rides/…` manifests)."""
	for k in ('ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'):
		if v := os.environ.get(f'R2_RW_{k}'):
			os.environ[f'R2_{k}'] = v


def _r2_creds(rw: bool = False) -> tuple[str, str, str]:
	"""(account id, access key id, secret) for the ctbk R2 bucket. `rw` picks
	the `R2_RW_`-prefixed pair (the default pair may be read-only), as does an
	unset default pair; CI's `R2_*` secret is itself the RW key, so `rw` falls
	back to it."""
	kp = 'R2_RW_' if (rw and os.environ.get('R2_RW_ACCESS_KEY_ID')) or not os.environ.get('R2_ACCESS_KEY_ID') else 'R2_'
	acct = os.environ.get('CLOUDFLARE_ACCOUNT_ID')
	akid = os.environ.get(f'{kp}ACCESS_KEY_ID')
	sk = os.environ.get(f'{kp}SECRET_ACCESS_KEY')
	if not (acct and akid and sk):
		raise click.ClickException(f'CLOUDFLARE_ACCOUNT_ID / {kp}ACCESS_KEY_ID / {kp}SECRET_ACCESS_KEY not set. `source .envrc`.')
	return acct, akid, sk


def _r2_client(rw: bool = False) -> tuple[object, str]:
	"""Build a boto3 S3 client pointed at the ctbk R2 endpoint. Reads
	`CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
	from the environment (typically sourced from `.envrc`); `rw` reads the
	`R2_RW_`-prefixed pair instead (the default pair may be read-only),
	as does an unset default pair. Returns (client, bucket_name)."""
	try:
		import boto3  # type: ignore[import-untyped]
	except ImportError as e:
		raise click.ClickException('boto3 not installed. `uv sync` or `pip install boto3`.') from e
	acct, akid, sk = _r2_creds(rw)
	bucket = os.environ.get('R2_BUCKET', 'ctbk')
	client = boto3.client(
		's3',
		endpoint_url=f'https://{acct}.r2.cloudflarestorage.com',
		aws_access_key_id=akid,
		aws_secret_access_key=sk,
		region_name='auto',
	)
	return client, bucket


@gbfs_r2.command('ls', help='List R2 keys under a prefix (default bucket: ctbk).')
@option('-c', '--count', 'count_only', is_flag=True, help='Print only the count, not each key.')
@option('-g', '--grep', 'grep_pat', default=None, help='Filter keys by substring (client-side after fetch).')
@option('-n', '--max', 'max_keys', type=int, default=1000, show_default=True, help='Max keys to return.')
@option('-s', '--size', 'show_size', is_flag=True, help='Print size (bytes) alongside each key.')
@option('-t', '--time', 'show_time', is_flag=True, help="Print each key's upload time (UTC) before it.")
@argument('prefix', metavar='PREFIX')
def gbfs_r2_ls(
	count_only: bool,
	grep_pat: str | None,
	max_keys: int,
	show_size: bool,
	show_time: bool,
	prefix: str,
) -> None:
	client, bucket = _r2_client()
	keys: list[tuple[str, int, datetime]] = []
	paginator = client.get_paginator('list_objects_v2')  # type: ignore[attr-defined]
	for page in paginator.paginate(Bucket=bucket, Prefix=prefix, PaginationConfig={'MaxItems': max_keys}):
		for c in page.get('Contents') or []:
			k = c['Key']
			if grep_pat and grep_pat not in k:
				continue
			keys.append((k, int(c.get('Size', 0)), c['LastModified']))
	if count_only:
		print(len(keys))
		return
	for k, sz, at in keys:
		cols = [at.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')] if show_time else []
		if show_size:
			cols.append(f'{sz:>12}')
		print('  '.join([*cols, k]))


@gbfs_r2.command('cp', help='Server-side copy KEY to DEST key (same bucket). With -r, KEY/DEST are prefixes: copy every key under KEY to the same suffix under DEST.')
@option('-f', '--force', is_flag=True, help='Overwrite DEST if it already exists.')
@option('-j', '--jobs', type=int, default=16, show_default=True, help='Concurrent copies (recursive mode).')
@option('-n', '--dry-run', is_flag=True, help='List planned copies without executing (recursive mode).')
@option('-r', '--recursive', is_flag=True, help='Prefix mode: copy all keys under KEY prefix to DEST prefix.')
@argument('key', metavar='KEY')
@argument('dest', metavar='DEST')
def gbfs_r2_cp(
	force: bool,
	jobs: int,
	dry_run: bool,
	recursive: bool,
	key: str,
	dest: str,
) -> None:
	client, bucket = _r2_client()
	if not recursive:
		if not force:
			try:
				client.head_object(Bucket=bucket, Key=dest)  # type: ignore[attr-defined]
				raise click.ClickException(f'{dest} exists (use -f to overwrite)')
			except client.exceptions.ClientError:  # type: ignore[attr-defined]
				pass
		client.copy_object(Bucket=bucket, Key=dest, CopySource={'Bucket': bucket, 'Key': key})  # type: ignore[attr-defined]
		err(f'{key} → {dest}')
		return
	from concurrent.futures import ThreadPoolExecutor
	src_pfx, dst_pfx = key.rstrip('/') + '/', dest.rstrip('/') + '/'
	paginator = client.get_paginator('list_objects_v2')  # type: ignore[attr-defined]
	def list_keys(pfx: str) -> set[str]:
		return {
			c['Key']
			for page in paginator.paginate(Bucket=bucket, Prefix=pfx)
			for c in page.get('Contents') or []
		}
	src_keys = sorted(list_keys(src_pfx))
	if not src_keys:
		raise click.ClickException(f'no keys under {src_pfx}')
	existing = set() if force else list_keys(dst_pfx)
	plan = [
		(k, dst_pfx + k[len(src_pfx):])
		for k in src_keys
		if force or dst_pfx + k[len(src_pfx):] not in existing
	]
	skipped = len(src_keys) - len(plan)
	if dry_run:
		for s, d in plan[:20]:
			err(f'  {s} → {d}')
		err(f'would copy {len(plan)} keys ({skipped} already exist)')
		return
	def cp(pair: tuple[str, str]) -> None:
		s, d = pair
		client.copy_object(Bucket=bucket, Key=d, CopySource={'Bucket': bucket, 'Key': s})  # type: ignore[attr-defined]
	with ThreadPoolExecutor(max_workers=jobs) as pool:
		for _ in pool.map(cp, plan):
			pass
	err(f'copied {len(plan)} keys {src_pfx} → {dst_pfx} ({skipped} already existed)')


@gbfs_r2.command('put', help='Upload a local file to an R2 key.')
@option('-t', '--content-type', default='application/json', show_default=True, help='Content-Type for the uploaded object.')
@argument('src', metavar='SRC', type=click.Path(exists=True, dir_okay=False))
@argument('key', metavar='KEY')
def gbfs_r2_put(content_type: str, src: str, key: str) -> None:
	client, bucket = _r2_client()
	body = Path(src).read_bytes()
	client.put_object(Bucket=bucket, Key=key, Body=body, ContentType=content_type)  # type: ignore[attr-defined]
	err(f'{src} → r2://{bucket}/{key} ({len(body):,} B)')


DATA_URL = 'https://data.ctbk.dev/'
CA_PREFIX = '.dvc/files/md5/'
IMMUTABLE = 'public, max-age=31536000, immutable'


def data_keys(obj: object) -> list[str]:
	"""R2 keys of every `https://data.ctbk.dev/…` URL in a parsed JSON value, in order of appearance, deduped."""
	keys: dict[str, None] = {}
	def walk(v: object) -> None:
		if isinstance(v, str):
			if v.startswith(DATA_URL):
				keys[v[len(DATA_URL):]] = None
		elif isinstance(v, dict):
			for x in v.values():
				walk(x)
		elif isinstance(v, list):
			for x in v:
				walk(x)
	walk(obj)
	return list(keys)


def set_headers(client: object, bucket: str, key: str, content_type: str, cache_control: str) -> bool:
	"""Give R2 object `key` this `Content-Type` and `Cache-Control`, by copying it onto itself with replaced
	metadata (same bytes, same ETag). Its other headers and custom metadata carry over. Returns False if it
	already had both. The copy is conditional on the ETag just read, and the result is checked."""
	head = client.head_object(Bucket=bucket, Key=key)  # type: ignore[attr-defined]
	if head.get('ContentType') == content_type and head.get('CacheControl') == cache_control:
		return False
	keep = {k: head[k] for k in ('ContentDisposition', 'ContentEncoding', 'ContentLanguage') if head.get(k)}
	client.copy_object(  # type: ignore[attr-defined]
		Bucket=bucket,
		Key=key,
		CopySource={'Bucket': bucket, 'Key': key},
		CopySourceIfMatch=head['ETag'],
		MetadataDirective='REPLACE',
		ContentType=content_type,
		CacheControl=cache_control,
		Metadata=head.get('Metadata') or {},
		**keep,
	)
	after = client.head_object(Bucket=bucket, Key=key)  # type: ignore[attr-defined]
	if (after['ETag'], after['ContentLength']) != (head['ETag'], head['ContentLength']):
		raise click.ClickException(
			f'{key}: ETag/size changed by the copy: {head["ETag"]} {head["ContentLength"]} → {after["ETag"]} {after["ContentLength"]}'
		)
	return True


@gbfs_r2.command('set-headers', help=(
	'Set `Content-Type` and `Cache-Control` on R2 objects in place (same bytes), so `data.ctbk.dev` serves them '
	'compressed and cacheable. Keys come from KEYS (keys or `data.ctbk.dev` URLs) and/or -m manifests. Idempotent: '
	'objects that already have both headers are only read. The default `immutable` Cache-Control is allowed only on '
	f'content-addressed keys (`{CA_PREFIX}…`).'
))
@option('-c', '--cache-control', default=IMMUTABLE, show_default=True, help='`Cache-Control` value.')
@option('-j', '--jobs', type=int, default=16, show_default=True, help='Concurrent objects.')
@option('-m', '--manifest', 'manifests', multiple=True, type=click.Path(exists=True, dir_okay=False), help='JSON file whose `data.ctbk.dev` URLs name keys to fix, e.g. `www/public/assets/station-urls.json`. Repeatable.')
@option('-n', '--dry-run', is_flag=True, help='Print the keys that would be read, then exit.')
@option('-t', '--content-type', default='application/json', show_default=True, help='`Content-Type` value.')
@argument('keys', nargs=-1, metavar='[KEY|URL]...')
def gbfs_r2_set_headers(
	cache_control: str,
	jobs: int,
	manifests: tuple[str, ...],
	dry_run: bool,
	content_type: str,
	keys: tuple[str, ...],
) -> None:
	todo = data_keys([*keys, *(json.loads(Path(m).read_text()) for m in manifests)])
	todo += [k for k in dict.fromkeys(keys) if not k.startswith(DATA_URL) and k not in todo]
	if not todo:
		raise click.ClickException('no keys: pass KEYs / URLs or -m a manifest')
	if 'immutable' in cache_control and (bad := [k for k in todo if not k.startswith(CA_PREFIX)]):
		raise click.ClickException(f'{len(bad)} key(s) outside {CA_PREFIX} would be marked immutable, e.g. {bad[0]}')
	if dry_run:
		print('\n'.join(todo))
		err(f'{len(todo)} keys')
		return
	from concurrent.futures import ThreadPoolExecutor
	client, bucket = _r2_client(rw=True)
	with ThreadPoolExecutor(max_workers=jobs) as pool:
		changed = [k for k, c in zip(todo, pool.map(lambda k: set_headers(client, bucket, k, content_type, cache_control), todo)) if c]
	for k in changed:
		err(f'set: {k}')
	err(f'{len(changed)} of {len(todo)} objects updated ({len(todo) - len(changed)} already had `{content_type}` + `{cache_control}`)')


@gbfs_r2.command('get', help='Download an R2 object: to stdout, or to a file with -o.')
@option('-o', '--out', 'out', default=None, help='Write here instead of stdout.')
@argument('key', metavar='KEY')
def gbfs_r2_get(out: str | None, key: str) -> None:
	client, bucket = _r2_client()
	body = client.get_object(Bucket=bucket, Key=key)['Body'].read()  # type: ignore[attr-defined]
	if out is None:
		sys.stdout.buffer.write(body)
	else:
		Path(out).write_bytes(body)
		err(f'r2://{bucket}/{key} → {out} ({len(body):,} B)')


@gbfs_r2.command('rm', help='Delete R2 keys — exact keys, or everything under a -p/--prefix.')
@option('-n', '--dry-run', is_flag=True, help='With -p: list what would be deleted and exit.')
@option('-p', '--prefix', is_flag=True, help='Treat each KEY as a prefix: page + batch-delete every object under it (1000/batch).')
@argument('keys', metavar='KEY...', nargs=-1, required=True)
def gbfs_r2_rm(dry_run: bool, prefix: bool, keys: tuple[str, ...]) -> None:
	client, bucket = _r2_client()
	if not prefix:
		for key in keys:
			client.head_object(Bucket=bucket, Key=key)  # type: ignore[attr-defined]  # raise if absent
			client.delete_object(Bucket=bucket, Key=key)  # type: ignore[attr-defined]
			err(f'deleted {key}')
		return
	paginator = client.get_paginator('list_objects_v2')  # type: ignore[attr-defined]
	for pfx in keys:
		todo = [
			c['Key']
			for page in paginator.paginate(Bucket=bucket, Prefix=pfx)
			for c in page.get('Contents') or []
		]
		if not todo:
			raise click.ClickException(f'no keys under {pfx}')
		total = sum(1 for _ in todo)
		if dry_run:
			for k in todo[:10]:
				err(f'  {k}')
			err(f'would delete {total} keys under {pfx}')
			continue
		deleted = 0
		for i in range(0, len(todo), 1000):
			batch = todo[i:i + 1000]
			resp = client.delete_objects(  # type: ignore[attr-defined]
				Bucket=bucket,
				Delete={'Objects': [{'Key': k} for k in batch], 'Quiet': True},
			)
			errors = resp.get('Errors') or []
			if errors:
				raise click.ClickException(f'{len(errors)} delete errors under {pfx}; first: {errors[0]}')
			deleted += len(batch)
		err(f'deleted {deleted} keys under {pfx}')


# ─── Station-cell vocabulary (specs/drop-luc-station-keys.md) ───────────

@gbfs.group('vocab', help='Frozen ragged station-cell vocabulary for the v4 pyramids.')
def gbfs_vocab() -> None:
	pass


@gbfs_vocab.command('gen', help='Generate `configs/pyramids/station-vocab.json` from the station registry (R2 denorm by default).')
@option('-o', '--out', default=None, help='Output path [default: configs/pyramids/station-vocab.json].')
@option('-r', '--registry', default=None, help='Local registry json (by_short_name -> {lat, lng}); default fetches `station-luc.json` from R2.')
@option('-T', '--threshold', type=int, default=4, show_default=True, help='Descend while a cell holds more than this many stations.')
def gbfs_vocab_gen(out: str | None, registry: str | None, threshold: int) -> None:
	from ctbk.pyramid_cascade.vocab import build_vocab, dump_vocab
	if registry:
		data = json.loads(Path(registry).read_text())
	else:
		client, bucket = _r2_client()
		obj = client.get_object(Bucket=bucket, Key='station-luc.json')  # type: ignore[attr-defined]
		data = json.loads(obj['Body'].read())
	stations = {sn: (e['lat'], e['lng']) for sn, e in data['by_short_name'].items()}
	vocab = build_vocab(stations, threshold)
	out_path = Path(out) if out else Path(__file__).parents[1] / 'configs/pyramids/station-vocab.json'
	out_path.write_text(dump_vocab(vocab, threshold, len(stations)))
	err(f'{len(vocab)} vocab cells (T={threshold}, {len(stations)} stations) → {out_path}')


@gbfs_vocab.command('check', help='Verify every station in station-luc.json is covered by the frozen vocab (its BASE_LEVEL cell is a vocab member). An uncovered station gets `s:` identity rows but NO cell rows — bbox/spatial queries silently miss it — and needs a deliberate vocab extension (re-keys shards). Exits nonzero listing uncovered stations.')
@option('-r', '--registry', default=None, help='station-luc.json path [default: www/public/assets/station-luc.json].')
@option('-v', '--vocab-path', default=None, help='Vocab path [default: configs/pyramids/station-vocab.json].')
def gbfs_vocab_check(registry: str | None, vocab_path: str | None) -> None:
	import s2cell
	from ctbk.pyramid_cascade.vocab import BASE_LEVEL, load_vocab
	root = Path(__file__).parents[1]
	reg_path = Path(registry) if registry else root / 'www/public/assets/station-luc.json'
	voc_path = Path(vocab_path) if vocab_path else root / 'configs/pyramids/station-vocab.json'
	data = json.loads(reg_path.read_text())['by_short_name']
	vocab = load_vocab(voc_path)
	uncovered = sorted(
		sn for sn, e in data.items()
		if e.get('active', True) and s2cell.lat_lon_to_token(e['lat'], e['lng'], BASE_LEVEL) not in vocab
	)
	n_active = sum(1 for e in data.values() if e.get('active', True))
	if uncovered:
		for sn in uncovered:
			e = data[sn]
			err(f'  UNCOVERED {sn}: ({e["lat"]:.5f}, {e["lng"]:.5f})')
		raise click.ClickException(
			f'{len(uncovered)}/{n_active} active station(s) outside vocab coverage — '
			f'extend the vocab deliberately (`vocab gen` re-keys shards; see specs/rides-v5.md)'
		)
	err(f'vocab check: all {n_active} active stations covered ({len(vocab)} vocab cells)')


# ─── Lambda executor (specs/avail-v3-lambda-cascade.md) ────────────────

LAMBDA_FUNC = 'ctbk-avail-cascade'


@gbfs.group('lambda', help='avail-v3 heavy-rung Lambda executor (`ctbk-avail-cascade`).')
def gbfs_lambda() -> None:
	pass


@gbfs_lambda.command('fill', help='Run the heavy-rung fill locally (same code path as the Lambda handler).')
@option('-C', '--config', 'config_name', default='avail', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-L', '--limit', type=int, default=None, help='Stop after this many gaps.')
@option('-n', '--dry-run', is_flag=True, help='Discover + list gaps, write nothing.')
@option('-R', '--no-register', is_flag=True, help='Skip D1 registration of written shards.')
def gbfs_lambda_fill(config_name: str, limit: int | None, dry_run: bool, no_register: bool) -> None:
	from ctbk.pyramid_cascade.lambda_exec import run_extension_fill
	config = Path(__file__).parents[1] / f'configs/pyramids/{config_name}.yaml'
	run_extension_fill(
		config.read_text(),
		fill_limit=limit,
		dry_run=dry_run,
		register=not no_register,
		pyramid_name=config_name,
	)


@gbfs_lambda.command('rebuild', help='Fan-out bulk rebuild: discover gaps locally, sync-invoke the rebuild Lambda once per shard, layered (tier, rung) finest-first (specs/avail-v3-lambda-rebuild.md).')
@option('-B', '--stale-before', default=None, help='Treat shards last-modified before this UTC ISO 8601 timestamp as stale — rebuild them in place.')
@option('-c', '--concurrency', type=int, default=16, show_default=True, help='Max concurrent Lambda invocations (function is unreserved; this is the only bound).')
@option('-C', '--config', 'config_name', default='avail', show_default=True, help='Pyramid config basename under configs/pyramids/ (also the D1 pyramid name).')
@option('-f', '--function', 'function_name', default=None, help='Lambda function to invoke [default: ctbk-avail-rebuild].')
@option('-k', '--keep-scaffolds', is_flag=True, help='Leave scaffold shards on R2 after a clean run (they are unregistered; a later re-run reuses them).')
@option('-L', '--limit', type=int, default=None, help='Stop after this many shards.')
@option('-n', '--dry-run', is_flag=True, help='Discover + print the layer plan with wall/cost estimates; invoke nothing.')
@option('--dot', 'dot_path', default=None, help='With -n: also write a Graphviz DAG of the build plan to this path.')
@option('-T', '--touch-tick', is_flag=True, help='First recycle the tick function\'s containers (env bump) and raise stale_before to the touch time — required for denorm re-keys, where warm ticks may keep writing tail shards with the OLD cached station-luc chains.')
def gbfs_lambda_rebuild(
	stale_before: str | None,
	concurrency: int,
	config_name: str,
	function_name: str | None,
	keep_scaffolds: bool,
	limit: int | None,
	dry_run: bool,
	dot_path: str | None,
	touch_tick: bool,
) -> None:
	from ctbk.pyramid_cascade.rebuild import REBUILD_FUNC, run_rebuild
	if stale_before is not None:
		sb = datetime.fromisoformat(stale_before)
		if sb.tzinfo is None:
			sb = sb.replace(tzinfo=timezone.utc)
	else:
		sb = None
	if sb is not None and not touch_tick:
		err('note: -B without -T — if this rebuild follows a station-luc re-key, '
			'warm tick containers may still write stale tail shards; consider -T')
	config = Path(__file__).parents[1] / f'configs/pyramids/{config_name}.yaml'
	run_rebuild(
		config.read_text(),
		stale_before=sb,
		touch_tick=touch_tick,
		concurrency=concurrency,
		function_name=function_name or REBUILD_FUNC,
		dry_run=dry_run,
		limit=limit,
		keep_scaffolds=keep_scaffolds,
		config_name=config_name,
		dot_path=dot_path,
	)


@gbfs_lambda.command('reconcile', help='Run the registration reconcile locally (laptop → true D1 primary): register expected∩storage shards missing from the registry. Containment for the 2026-07-28 D1 REST split-brain (Lambda-side writes forked).')
@option('-C', '--config', 'config_name', default='avail-v5', show_default=True, help='Pyramid config basename (also the D1 pyramid name).')
@option('-f', '--force', is_flag=True, help='Re-register EVERY built shard (expected ∩ storage), not just stranded ones, bumping `written_at` to now — after an in-place rebuild at the same keys, so RG-manifest fills made against the old bytes read as stale.')
@option('-n', '--dry-run', is_flag=True, help='Print the keys it would (re-)register; no writes.')
def gbfs_lambda_reconcile(config_name: str, force: bool, dry_run: bool) -> None:
	# Laptop registry writes go through the prod api worker's D1 binding.
	_use_r2_rw_env()
	os.environ.setdefault('CTBK_REGISTRY_URL', API_URLS['prod'])
	from pyrmts import parse_pyramid_yaml, pyramid_from_config
	from ctbk.pyramid_cascade.d1_http import register_shard, registered_keys
	from ctbk.pyramid_cascade.engine_check import merged_yaml, _rides_anchor
	from ctbk.pyramid_cascade.fsck import discover_gaps
	from ctbk.pyramid_cascade.lite import AVAIL_GENESIS, RIDES_GENESIS
	from ctbk.pyramid_cascade.storage import storage_from_cfg
	from pyrmts.keys import template_has_hash
	cfg = parse_pyramid_yaml(merged_yaml(config_name))
	if template_has_hash(cfg.keyTemplate):
		# Expected keys can't be derived from a hashed template, and a LIST
		# holds superseded versions (orphans until `gc`): registering from
		# storage would swap slots back to stale blobs. Writers record their
		# keys in the build manifest; sync that instead.
		raise click.ClickException(
			f'{config_name}: content-hashed keyTemplate — reconcile from the build manifest: '
			f'`ctbk gbfs engine register s3://<bucket>/<prefix>/manifest.jsonl`')
	pyramid = pyramid_from_config(cfg, storage_from_cfg(cfg.storage))
	now = datetime.now(timezone.utc)
	# Genesis is config-specific: rides reaches back to 2013-06, avail only to
	# 2026-04. Using AVAIL_GENESIS for a rides config would exclude ~13 years of
	# shards from the expected set, so they'd never be registered.
	genesis = RIDES_GENESIS if _rides_anchor(config_name) else AVAIL_GENESIS
	_gaps, existing, expected_by_tier = discover_gaps(pyramid, (genesis, now))
	registered = set() if force else registered_keys(config_name)
	stranded = [
		e for shards in expected_by_tier.values() for e in shards
		if e.key in existing and e.key not in registered
	]
	if dry_run:
		for e in stranded:
			print(e.key)
		err(f'{len(stranded)} {"built" if force else "stranded"} ({config_name})')
		return
	for e in stranded:
		register_shard(
			pyramid=config_name,
			tier=e.tier,
			shard_dur=e.shard_dur,
			period_start_ms=int(e.period_start.timestamp() * 1000),
			period_end_ms=int(e.period_end.timestamp() * 1000),
			key=e.key,
			written_at_ms=int(now.timestamp() * 1000),
		)
	print(f'{config_name}: re-registered {len(stranded)}')


@gbfs_lambda.command('invoke', help='Async-invoke the Lambda (fire one fill run now instead of waiting for the cron tick).')
@option('-C', '--config', 'config_name', default=None, help='Pyramid config payload (e.g. avail-v5) [default: none → handler default `avail`].')
@option('-f', '--function', 'function_name', default=LAMBDA_FUNC, show_default=True, help='Lambda function name.')
def gbfs_lambda_invoke(config_name: str | None, function_name: str) -> None:
	import boto3
	payload = json.dumps({'config': config_name}).encode() if config_name else b'{}'
	resp = boto3.client('lambda').invoke(
		FunctionName=function_name, InvocationType='Event', Payload=payload)
	print(f"status: {resp['StatusCode']}")


@gbfs_lambda.command('logs', help='Recent CloudWatch log lines (filtered to fill activity).')
@option('-a', '--all', 'show_all', is_flag=True, help='All lines, not just fill summaries/writes/errors.')
@option('-f', '--function', 'function_name', default=LAMBDA_FUNC, show_default=True, help='Lambda function name (log group /aws/lambda/<name>).')
@option('-m', '--minutes', type=int, default=30, show_default=True, help='Look-back window.')
def gbfs_lambda_logs(show_all: bool, function_name: str, minutes: int) -> None:
	import re
	import boto3
	logs = boto3.client('logs')
	start = int((datetime.now(timezone.utc) - timedelta(minutes=minutes)).timestamp() * 1000)
	pat = re.compile(r'fillable gaps|extension fill|wrote \(|no_inputs|ERROR|Task timed|REPORT')
	paginator = logs.get_paginator('filter_log_events')
	for page in paginator.paginate(logGroupName=f'/aws/lambda/{function_name}', startTime=start):
		for ev in page['events']:
			msg = ev['message'].rstrip()
			if show_all or pat.search(msg):
				ts = datetime.fromtimestamp(ev['timestamp'] / 1000, timezone.utc).strftime('%H:%M:%S')
				print(f'{ts} {msg[:160]}')


# ─── Cross-pyramid API parity + latency (avail-v5 cutover) ─────────────

API_URLS = {
	'dev': 'https://ctbk-gbfs-api-dev.hccs-ctbk.workers.dev',
	'prod': 'https://ctbk-gbfs-api.hccs-ctbk.workers.dev',
}
AVAIL_METRIC_NAMES = ('bikes', 'ebikes', 'docks', 'disabled', 'pending')


@gbfs.command('api-check', help='Contract checks of the live api worker against real data: goldens for closed rides windows + invariants (latest consolidated month covered at every fine rides tier, final bin of half-open ranges, canonical == raw totals, `/cells` == plain, plausible avail/smg/stations). Exits 1 on any failure. `ctbk/api_check.py`.')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True)
@option('-k', '--only', multiple=True, help='Run only checks whose name contains this (repeatable).')
@option('-m', '--rides-month', default=None, help='Month for the latest-month rides coverage checks, YYYYMM or YYYY-MM [default: latest consolidated `.dvc` in this checkout].')
@option('-u', '--update-goldens', is_flag=True, help='(Re)write `ctbk/api_check_goldens/*.json` from the live responses instead of comparing.')
def gbfs_api_check(
	env_name: str,
	only: tuple[str, ...],
	rides_month: str | None,
	update_goldens: bool,
) -> None:
	from ctbk.api_check import run
	results = run(API_URLS[env_name], update_goldens, only, rides_month)
	for name, ok, detail in results:
		print(f'{"✓" if ok else "✗"} {name}: {detail}')
	failed = [name for name, ok, _ in results if not ok]
	err(f'{len(results) - len(failed)}/{len(results)} checks passed' + (' (goldens updated)' if update_goldens else ''))
	if failed:
		sys.exit(1)


def _timed_get_json(url: str) -> tuple[object, float]:
	"""GET `url`; its parsed JSON body and wall time in ms (an HTTP error's JSON body, if any, is returned as the body)."""
	t0 = time.perf_counter()
	req = _urlrequest.Request(url, headers={'User-Agent': 'ctbk-api-compare/1.0'})
	try:
		with _urlrequest.urlopen(req, timeout=120) as r:
			raw = r.read()
		body: object = json.loads(raw)
	except HTTPError as e:
		raw = e.read()
		try:
			body = {'http_status': e.code, 'body': json.loads(raw)}
		except ValueError:
			body = {'http_status': e.code, 'body': raw.decode(errors='replace')[:200]}
	return body, (time.perf_counter() - t0) * 1000


def _body_diff(a: object, b: object) -> str:
	"""One line on where two JSON bodies first differ."""
	if isinstance(a, dict) and isinstance(b, dict):
		if a.keys() != b.keys():
			return f'keys {sorted(a)} vs {sorted(b)}'
		for k in a:
			if a[k] != b[k]:
				return f'{k}: {_body_diff(a[k], b[k])}'
	if isinstance(a, list) and isinstance(b, list):
		if len(a) != len(b):
			return f'{len(a)} vs {len(b)} items'
		i = next(i for i, (x, y) in enumerate(zip(a, b)) if x != y)
		return f'[{i}] {_body_diff(a[i], b[i])}'
	return f'{json.dumps(a)[:120]} vs {json.dumps(b)[:120]}'


@gbfs.command('api-compare', help='Replay api paths against two workers (default prod, then dev), alternating, `-n` rounds each: compare the bodies of each side\'s first response, and report each side\'s median latency (the first round is cold for a shard neither side has touched). Paths as `/api/…?…` arguments, or one per line from `-f` (`#` lines skipped, a leading `<n>ms ` dropped). A window reaching the present can differ legitimately (tip shards change every minute). Exits 1 if any pair of bodies differs.')
@option('-a', '--a-env', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='First worker.')
@option('-b', '--b-env', type=click.Choice(['dev', 'prod']), default='dev', show_default=True, help='Second worker.')
@option('-C', '--no-cache', is_flag=True, help='Miss the workers\' edge caches: append a unique `_nc=` param to every request (the routes cache by full URL), so each round times the read path itself.')
@option('-f', '--paths-file', type=click.File(), default=None, help='Read paths from this file (`-` for stdin).')
@option('-n', '--rounds', type=int, default=3, show_default=True, help='Requests per path per worker.')
@argument('paths', nargs=-1)
def gbfs_api_compare(
	a_env: str,
	b_env: str,
	no_cache: bool,
	paths_file,
	rounds: int,
	paths: tuple[str, ...],
) -> None:
	todo = list(paths)
	if paths_file is not None:
		for line in paths_file:
			line = re.sub(r'^\d+ms\s+', '', line.strip())
			if line and not line.startswith('#'):
				todo.append(line)
	if not todo:
		raise click.UsageError('no paths given')
	differ = 0
	for path in todo:
		times: dict[str, list[float]] = {a_env: [], b_env: []}
		first: dict[str, object] = {}
		for _ in range(rounds):
			for env in (a_env, b_env):
				url = API_URLS[env] + path
				if no_cache:
					url += f'{"&" if "?" in path else "?"}_nc={time.time_ns()}'
				body, ms = _timed_get_json(url)
				first.setdefault(env, body)
				times[env].append(ms)
		same = first[a_env] == first[b_env]
		differ += not same
		med = {env: sorted(t)[len(t) // 2] for env, t in times.items()}
		cold = {env: t[0] for env, t in times.items()}
		print(
			f'{"=" if same else "≠"} {a_env} {med[a_env]:.0f}ms (cold {cold[a_env]:.0f}) | {b_env} {med[b_env]:.0f}ms (cold {cold[b_env]:.0f}) {path}'
			+ ('' if same else f'\n    {_body_diff(first[a_env], first[b_env])}'),
			flush=True,
		)
	if differ:
		raise click.ClickException(f'{differ}/{len(todo)} paths\' bodies differ')


@gbfs.command('parity', help='API-level parity + latency: query the baseline (`avail`) and candidate (`avail-v5`) pyramids over a station + coarse-cell matrix, compare series values, report timings. Station mapping: v3 `cells=<LUC L15 cell>` ≡ v5 `cells=s:<short_name>`. `-B` adds v5 bbox-exactness cases (bbox rollup ≡ rollup of its stations\' identity keys).')
@option('-B', '--bbox', 'bboxes', multiple=True, help='v5 bbox exactness case, `minLat,minLng,maxLat,maxLng` (repeatable) [default: one Bay Ridge box].')
@option('-b', '--bin-budget', type=int, default=24, show_default=True, help='Bins per query.')
@option('-c', '--cell', 'coarse_cells', multiple=True, help='Coarse vocab cell to compare on both pyramids (repeatable) [default: 3 built-ins].')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='dev', show_default=True)
@option('-n', '--num-stations', type=int, default=8, show_default=True, help='Deterministic sample size from the station registry.')
@option('-r', '--range', 'range_', default=None, help='`FROM/TO` UTC ISO [default: the last closed UTC day].')
@option('-R', '--reducer', default='mean', show_default=True)
@option('-t', '--tolerance', type=float, default=1e-9, show_default=True, help='Max abs value diff treated as equal.')
def gbfs_parity(
	bboxes: tuple[str, ...],
	bin_budget: int,
	coarse_cells: tuple[str, ...],
	env_name: str,
	num_stations: int,
	range_: str | None,
	reducer: str,
	tolerance: float,
) -> None:
	import random
	import time as _time
	base = API_URLS[env_name]
	if range_:
		from_s, _, to_s = range_.partition('/')
	else:
		day = (datetime.now(timezone.utc) - timedelta(days=1)).strftime('%Y-%m-%d')
		from_s, to_s = f'{day}T00:00:00Z', (datetime.fromisoformat(day) + timedelta(days=1)).strftime('%Y-%m-%dT00:00:00Z')

	def q(pyramid: str, cells: str | None, bbox: str | None = None) -> tuple[dict[int, dict[str, float]], float]:
		from urllib.parse import quote
		# Identity keys embed raw short_names (spaces, `&`, …) — must be
		# percent-encoded or urllib rejects the URL outright.
		sel = f'cells={quote(cells, safe=",:._-")}' if cells is not None else f'bbox={bbox}'
		# `cb=`: /api/avail-v3 responses are CF-cached 24h immutable — every
		# probe must cache-bust or it compares stale entries.
		url = (f'{base}/api/avail-v3?from={from_s}&to={to_s}&bin_budget={bin_budget}'
			   f'&reducer={reducer}&{sel}&cb={random.randrange(1 << 30)}'
			   + (f'&pyramid={pyramid}' if pyramid != 'avail' else ''))
		t0 = _time.time()
		req = _urlrequest.Request(url, headers={'User-Agent': 'ctbk-parity/1.0'})
		with _urlrequest.urlopen(req, timeout=60) as resp:
			body = json.loads(resp.read())
		wall = _time.time() - t0
		out: dict[int, dict[str, float]] = {}
		for rec in body.get('records', []):
			out[rec['dt']] = {m: rec.get(m) for m in AVAIL_METRIC_NAMES}
		return out, wall

	def diff(a: dict, b: dict) -> tuple[int, float, int]:
		"""(mismatched values, max abs diff, bins only on one side)."""
		mism, mx = 0, 0.0
		for dt in a.keys() & b.keys():
			for m in AVAIL_METRIC_NAMES:
				va, vb = a[dt][m], b[dt][m]
				if va is None or vb is None:
					if va != vb:
						mism += 1
					continue
				d = abs(va - vb)
				mx = max(mx, d)
				if d > tolerance:
					mism += 1
		return mism, mx, len(a.keys() ^ b.keys())

	client, bucket = _r2_client()
	luc = json.loads(client.get_object(Bucket=bucket, Key='station-luc.json')['Body'].read())  # type: ignore[attr-defined]
	active = sorted(sn for sn, e in luc['by_short_name'].items() if e.get('active'))
	step = max(1, len(active) // num_stations)
	sample = active[::step][:num_stations]

	walls: dict[str, list[float]] = {'avail': [], 'avail-v5': []}
	failures = 0
	print(f'range {from_s}/{to_s} · {len(sample)} stations · reducer={reducer} · env={env_name}')
	for sn in sample:
		cell = luc['by_short_name'][sn]['cell']
		a, wa = q('avail', cell)
		b, wb = q('avail-v5', f's:{sn}')
		walls['avail'].append(wa)
		walls['avail-v5'].append(wb)
		mism, mx, lonely = diff(a, b)
		ok = mism == 0 and lonely == 0
		failures += 0 if ok else 1
		print(f'  {"✓" if ok else "✗"} s:{sn:<10} bins {len(a)}/{len(b)}  mismatches {mism}  maxΔ {mx:.2e}  lonely {lonely}  ({wa:.2f}s vs {wb:.2f}s)')
	for bb in bboxes or ('40.60,-74.05,40.62,-74.02',):
		# v5 bbox exactness: the bbox's vocab cover must serve exactly the
		# union of its stations' identity rows (cell rows ≡ Σ member
		# stations by construction — same monoid).
		mn_lat, mn_lng, mx_lat, mx_lng = (float(x) for x in bb.split(','))
		wanted = sorted(
			sn for sn, e in luc['by_short_name'].items()
			if mn_lat <= e['lat'] <= mx_lat and mn_lng <= e['lng'] <= mx_lng
		)
		a, wa = q('avail-v5', None, bbox=bb)
		b, wb = q('avail-v5', ','.join(f's:{sn}' for sn in wanted))
		walls['avail-v5'] += [wa, wb]
		mism, mx, lonely = diff(a, b)
		ok = mism == 0 and lonely == 0
		failures += 0 if ok else 1
		print(f'  {"✓" if ok else "✗"} bbox {bb} ({len(wanted)} stations)  bins {len(a)}/{len(b)}  mismatches {mism}  maxΔ {mx:.2e}  lonely {lonely}  ({wa:.2f}s vs {wb:.2f}s)')
	for cell in coarse_cells or ('89c2454', '89c245', '89c25c4'):
		a, wa = q('avail', cell)
		b, wb = q('avail-v5', cell)
		walls['avail'].append(wa)
		walls['avail-v5'].append(wb)
		mism, mx, lonely = diff(a, b)
		ok = mism == 0 and lonely == 0
		failures += 0 if ok else 1
		print(f'  {"✓" if ok else "✗"} cell {cell:<8} bins {len(a)}/{len(b)}  mismatches {mism}  maxΔ {mx:.2e}  lonely {lonely}  ({wa:.2f}s vs {wb:.2f}s)')
	for name, ws in walls.items():
		ws = sorted(ws)
		p50, p95 = ws[len(ws) // 2], ws[min(len(ws) - 1, int(len(ws) * 0.95))]
		print(f'latency {name}: p50 {p50:.2f}s  p95 {p95:.2f}s  n={len(ws)}')
	sys.exit(1 if failures else 0)


@gbfs.command('rides-rekey-check', help='Validation gate for a rides rebuild (`specs/rides-rekey.md`, `specs/station-id-trailing-zero.md`): candidate `/api/rides` (raw-id + materialized `c:` rows) vs a baseline route, monthly `count` series per anchor. Unmerged stations and bboxes must match exactly (with -x, stations the repair touches are reported as expected diffs and bboxes are informational — whole-system equality is `rides-totals-diff`\'s); merged clusters must equal the sum of their members\' `?raw=1` rows.')
@option('-a', '--anchor', 'anchors', multiple=True, type=click.Choice(['start', 'end']), help='Anchor (repeatable) [default: both].')
@option('-B', '--bbox', 'bboxes', multiple=True, help='Region case, `minLat,minLng,maxLat,maxLng` (repeatable) [default: Bay Ridge + lower Manhattan + all NYC/JC].')
@option('-b', '--bin', 'bin_', default='1mo', show_default=True, help='Output bin.')
@option('-c', '--candidate', default=API_URLS['dev'], show_default=True, help='Worker serving the candidate `/api/rides`.')
@option('-C', '--baseline', default=API_URLS['prod'], show_default=True, help='Worker serving the baseline route.')
@option('-L', '--luc-key', default='station-luc.json', show_default=True, help='R2 key of the station registry the candidate serves (a candidate `STATION_LUC_KEY`); drives the station sample.')
@option('-M', '--canon-key', default='stations/station-canonicalize-map.json', show_default=True, help='R2 key of the id-map the candidate serves (a candidate `CANON_MAP_KEY`); drives merged/unmerged classification.')
@option('-m', '--num-merged', type=int, default=6, show_default=True, help='Deterministic sample of merged clusters.')
@option('-n', '--num-stations', type=int, default=8, show_default=True, help='Deterministic sample of unmerged stations.')
@option('-p', '--num-repairs', type=int, default=6, show_default=True, help='With -x: repaired pairs to print (baseline vs candidate raw totals).')
@option('-r', '--range', 'range_', default='2013-06-01T00:00:00Z/2026-09-01T00:00:00Z', show_default=True, help='`FROM/TO` UTC ISO.')
@option('-R', '--baseline-route', default='/api/rides', show_default=True, help='Baseline route (`/api/rides-v5` for the original re-key gate; retired).')
@option('-x', '--expect-diff', 'repairs_path', default=None, help='`station-trailing-zero-repairs.json`: stations a repair touches (each pair\'s ids + before/after canonicals, plus every station whose cluster differs between the live id-map and -M) may differ from baseline.')
def gbfs_rides_rekey_check(
	anchors: tuple[str, ...],
	bboxes: tuple[str, ...],
	bin_: str,
	candidate: str,
	baseline: str,
	luc_key: str,
	canon_key: str,
	num_merged: int,
	num_stations: int,
	num_repairs: int,
	range_: str,
	baseline_route: str,
	repairs_path: str | None,
) -> None:
	import time as _time
	from collections import defaultdict
	from urllib.parse import quote
	from_s, _, to_s = range_.partition('/')
	# Closed-period responses are edge-cached `immutable` for a day, so a
	# check after a rebuild / serving change would compare stale bodies;
	# a per-run nonce param makes every URL a cache miss.
	nonce = f'{_time.time():.0f}'

	def q(base: str, route: str, anchor: str, sel: str, raw: bool = False) -> tuple[dict, float]:
		"""`{(dt, cell|None): count}` summed over dims, plus wall seconds."""
		url = (f'{base}{route}?anchor={anchor}&from={from_s}&to={to_s}&bin={bin_}&reducer=sum&{sel}'
			   + ('&raw=1' if raw else '') + f'&_nc={nonce}')
		t0 = _time.time()
		req = _urlrequest.Request(url, headers={'User-Agent': 'ctbk-rides-rekey-check/1.0'})
		with _urlrequest.urlopen(req, timeout=120) as resp:
			body = json.loads(resp.read())
		out: dict = defaultdict(int)
		for rec in body['records']:
			out[(rec['dt'], rec.get('cell'))] += rec['count']
		return dict(out), _time.time() - t0

	def cells_sel(keys: list[str]) -> str:
		# Short names embed spaces/`&`; percent-encode.
		return 'cells=' + quote(','.join(keys), safe=',:._-')

	def by_dt(series: dict) -> dict[int, int]:
		out: dict[int, int] = defaultdict(int)
		for (dt, _cell), v in series.items():
			out[dt] += v
		return dict(out)

	def cmp(a: dict[int, int], b: dict[int, int]) -> str | None:
		"""None when equal, else a short description of the difference."""
		if a == b:
			return None
		bad = sorted(dt for dt in a.keys() | b.keys() if a.get(dt, 0) != b.get(dt, 0))
		first = datetime.fromtimestamp(bad[0] / 1000, timezone.utc).strftime('%Y-%m')
		return f'{len(bad)} bins differ (first {first}); totals {sum(a.values())} vs {sum(b.values())}'

	client, bucket = _r2_client()

	def r2_json(key: str):
		return json.loads(client.get_object(Bucket=bucket, Key=key)['Body'].read())  # type: ignore[attr-defined]

	luc = r2_json(luc_key)
	canon_map = r2_json(canon_key)
	expected: set[str] = set()
	repairs: list[dict] = []
	if repairs_path:
		repairs = json.loads(Path(repairs_path).read_text())
		for r in repairs:
			expected |= {r['n'], r['n0'], r['before']['canon'], *(a['canon'] for a in r['after'].values())}
		live_map = r2_json('stations/station-canonicalize-map.json')
		for k in live_map.keys() | canon_map.keys():
			if live_map.get(k) != canon_map.get(k):
				expected |= {k[2:], *(v[2:] for v in (live_map.get(k), canon_map.get(k)) if v)}
	members: dict[str, list[str]] = defaultdict(list)
	for raw_key, canon in canon_map.items():
		members[canon[2:]].append(raw_key)
	stations = sorted(luc['by_short_name'])
	unmerged = [sn for sn in stations if f's:{sn}' not in canon_map]
	merged = [sn for sn in stations if canon_map.get(f's:{sn}') == f'c:{sn}']
	sample_u = unmerged[::max(1, len(unmerged) // num_stations)][:num_stations]
	sample_m = merged[::max(1, len(merged) // num_merged)][:num_merged]

	failures = 0
	walls: dict[str, list[float]] = {'candidate': [], 'baseline': []}
	print(f'range {from_s}/{to_s} · bin {bin_} · {len(sample_u)} unmerged + {len(sample_m)} merged stations'
		  + (f' · {len(expected)} stations expected to differ' if repairs_path else ''))
	for anchor in anchors or ('start', 'end'):
		print(f'anchor={anchor}')
		for sn in sample_u:
			a, wa = q(candidate, '/api/rides', anchor, cells_sel([f's:{sn}']))
			b, wb = q(baseline, baseline_route, anchor, cells_sel([f's:{sn}']))
			walls['candidate'].append(wa)
			walls['baseline'].append(wb)
			d = cmp(by_dt(a), by_dt(b))
			exp = sn in expected
			failures += d is not None and not exp
			mark = '~' if d and exp else '✗' if d else '✓'
			print(f'  {mark} unmerged s:{sn:<10} {d or f"{sum(a.values())} rides"}{"  (expected: repair)" if d and exp else ""}  ({wa:.2f}s vs {wb:.2f}s)')
		for sn in sample_m:
			a, wa = q(candidate, '/api/rides', anchor, cells_sel([f's:{sn}']))
			b, wb = q(baseline, baseline_route, anchor, cells_sel([f's:{sn}']))
			r, _ = q(candidate, '/api/rides/cells', anchor, cells_sel(members[sn]), raw=True)
			walls['candidate'].append(wa)
			walls['baseline'].append(wb)
			d_raw = cmp(by_dt(a), by_dt(r))
			d_base = cmp(by_dt(a), by_dt(b))
			failures += d_raw is not None
			per_id = defaultdict(int)
			for (_dt, cell), v in r.items():
				per_id[cell] += v
			split = ' + '.join(f'{k}={per_id.get(k, 0)}' for k in members[sn])
			print(f'  {"✗" if d_raw else "✓"} merged   c:{sn:<10} {sum(a.values())} = {split}'
				  + (f'  [raw sum: {d_raw}]' if d_raw else '')
				  + (f'  [vs baseline: {d_base}]' if d_base else '  [= baseline]'))
		for bb in bboxes or ('40.60,-74.05,40.62,-74.02', '40.70,-74.02,40.73,-73.98', '40.55,-74.10,40.90,-73.80'):
			a, wa = q(candidate, '/api/rides', anchor, f'bbox={bb}')
			b, wb = q(baseline, baseline_route, anchor, f'bbox={bb}')
			walls['candidate'].append(wa)
			walls['baseline'].append(wb)
			d = cmp(by_dt(a), by_dt(b))
			failures += d is not None and not repairs_path
			mark = '~' if d and repairs_path else '✗' if d else '✓'
			print(f'  {mark} bbox {bb}  {d or f"{sum(a.values())} rides"}  ({wa:.2f}s vs {wb:.2f}s)')
		for r in repairs[:num_repairs]:
			ids = [r['n'], r['n0']]
			a, _ = q(candidate, '/api/rides/cells', anchor, cells_sel([f's:{i}' for i in ids]), raw=True)
			b, _ = q(baseline, '/api/rides/cells', anchor, cells_sel([f's:{i}' for i in ids]), raw=True)
			tot = lambda series, i: sum(v for (_dt, cell), v in series.items() if cell == f's:{i}')
			print(f'  · repaired {r["n"]}/{r["n0"]}: baseline raw ' + ' + '.join(f's:{i}={tot(b, i)}' for i in ids)
				  + ' → candidate raw ' + ' + '.join(f's:{i}={tot(a, i)}' for i in ids))
	for name, ws in walls.items():
		ws = sorted(ws)
		print(f'latency {name}: p50 {ws[len(ws) // 2]:.2f}s  p95 {ws[min(len(ws) - 1, int(len(ws) * 0.95))]:.2f}s  n={len(ws)}')
	sys.exit(1 if failures else 0)


@gbfs.command('rides-totals-diff', help='Whole-system ride totals per year, candidate vs baseline rides pyramid, read straight from the `1mo/16y` shards on R2 (no worker, no CPU limit): the sum of the L6 vocab-cell rows, i.e. every *mapped* ride (coordinate-fallback rides have no vocab cells). Covers the built `16y` shards — `2000` (2013–2015) until the `2016` period closes. Shards come from each side\'s D1 registry (`<name>-<anchor>`), so a candidate registered under another name over the same content-hashed prefix compares fine. Exits 1 if any year differs.')
@option('-a', '--anchor', 'anchors', multiple=True, default=('start', 'end'), show_default=True, help='Anchor(s) to compare.')
@option('-c', '--candidate', default='rides-next', show_default=True, help='Candidate registry name base (pyramids `<name>-<anchor>`).')
@option('-C', '--baseline', default='rides', show_default=True, help='Baseline registry name base.')
def gbfs_rides_totals_diff(
	anchors: tuple[str, ...],
	candidate: str,
	baseline: str,
) -> None:
	import io
	import pandas as pd
	import pyarrow.parquet as pq
	from ctbk.pyramid_cascade.d1_http import registered_keys
	os.environ.setdefault('CTBK_REGISTRY_URL', API_URLS['prod'])
	client, bucket = _r2_client()

	def yearly(name: str, anchor: str) -> 'pd.Series':
		# Keys come from the registry (pyramid `<name>-<anchor>`), not the
		# template: content-hashed keys (`…/2000.<hash>.parquet`) aren't
		# derivable, and the key prefix needn't match the registry name.
		keys = registered_keys(f'{name}-{anchor}')
		frames = []
		for y0 in (2000, 2016):
			slot = f'/{anchor}/1mo/16y/{y0}.'
			key = next((k for k in keys if slot in k), None)
			if key is None:
				continue
			body = client.get_object(Bucket=bucket, Key=key)['Body'].read()  # type: ignore[attr-defined]
			df = pq.read_table(io.BytesIO(body), columns=['dt', 'cell', 'count_sum']).to_pandas()
			frames.append(df[(df.cell.str.len() == 6) & ~df.cell.str.startswith(('s:', 'c:'))])
		df = pd.concat(frames)
		df['y'] = pd.to_datetime(df.dt, unit='ms').dt.year
		return df.groupby('y').count_sum.sum()

	failed = False
	for a in anchors:
		cand, base = yearly(candidate, a), yearly(baseline, a)
		d = cand.sub(base, fill_value=0)
		diffs = {int(y): int(v) for y, v in d.items() if v}
		failed |= bool(diffs)
		print(f'{a}: {"OK" if not diffs else "DIFF"} total Δ {int(d.sum()):+,} of {int(base.sum()):,}' + (f'; by year {diffs}' if diffs else ''))
	sys.exit(1 if failed else 0)


# ─── shard invalidation (specs/shard-invalidation-adoption.md) ─────────


@gbfs.command('invalidate', help='Append a repair interval `[FROM, TO)` (UTC ISO) to the pyramid\'s R2 invalidation journal; the next extension-fill tick rebuilds every overlapping built shard in place (fine→coarse, re-registered). With -l, just print the journal; with -P, drop spent entries.')
@option('-C', '--config', 'config_name', default='avail-v5', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-l', '--list', 'list_only', is_flag=True, help='Print current journal entries; no append.')
@option('-P', '--prune', is_flag=True, help='Drop entries whose overlapping shards (the genesis→now min-cover a fill enumerates) were all rebuilt after the entry; no append. A fill prunes only entries inside its own range, so an entry reaching before genesis outlives its repair.')
@argument('from_', metavar='FROM', required=False)
@argument('to', metavar='TO', required=False)
def gbfs_invalidate(
	config_name: str,
	list_only: bool,
	prune: bool,
	from_: str | None,
	to: str | None,
) -> None:
	from pyrmts_engine.invalidation import invalidate, journal_key, load_invalidations
	from ctbk.pyramid_cascade.engine_check import load_pyramid
	_use_r2_rw_env()  # the journal lives under the pyramid prefix, not readable with the RO pair
	pyramid = load_pyramid(config_name)
	if (list_only or prune) and (from_ is not None or to is not None):
		raise click.UsageError('-l/--list and -P/--prune take no FROM/TO arguments')
	if prune:
		from pyrmts import list_expected_shards
		from pyrmts_engine.invalidation import prune_spent, slot_write_times
		from ctbk.pyramid_cascade.engine_check import _rides_anchor
		from ctbk.pyramid_cascade.lite import AVAIL_GENESIS, RIDES_GENESIS
		genesis = RIDES_GENESIS if _rides_anchor(config_name) else AVAIL_GENESIS
		expected = list_expected_shards(pyramid, (genesis, datetime.now(timezone.utc)))
		n_pruned, n_left = prune_spent(pyramid, expected, mtimes=slot_write_times(pyramid))
		err(f'{journal_key(pyramid)}: pruned {n_pruned} spent entries ({n_left} remain)')
		return
	if list_only:
		entries, _ = load_invalidations(pyramid)
		for e in entries:
			print(f'[{e.start.isoformat()}, {e.end.isoformat()}) requested_at={e.requested_at.isoformat()}')
		err(f'{journal_key(pyramid)}: {len(entries)} entries')
		return
	if from_ is None or to is None:
		raise click.UsageError('FROM and TO are required (or use -l/--list)')
	def parse_utc(s: str) -> datetime:
		d = datetime.fromisoformat(s)
		return d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d
	interval = (parse_utc(from_), parse_utc(to))
	n = invalidate(pyramid, interval)
	err(f'{journal_key(pyramid)}: appended [{interval[0].isoformat()}, {interval[1].isoformat()}) — {n} entries pending repair')


# ─── rides-v5 monthly cadence (specs/rides-v5.md §monthly cadence) ─────

RIDES_ANCHOR_SPECS = (
	('rides-start', 'rides/start', 'ctbk_engine_src:rides_start'),
	('rides-end', 'rides/end', 'ctbk_engine_src:rides_end'),
)

# Time-first transposes for the timelapse map (`specs/timelapse-map.md`):
# same (config, R2 prefix, Batch source factory) triple shape. Built at
# their own prefixes by `engine submit -C rides-tl-<a> -R`; extended
# monthly by `rides-tl-extend` (a sibling of `rides-extend`, so a `rides-tl`
# failure can't block the month's `rides` fills or the site deploy).
RIDES_TL_ANCHOR_SPECS = (
	('rides-tl-start', 'rides-tl/start', 'ctbk_engine_src:rides_tl_start'),
	('rides-tl-end', 'rides-tl/end', 'ctbk_engine_src:rides_tl_end'),
)

# Minute-first serving builds: full history passed exact monoid parity
# against every hourly cell-bin before prefix adoption.
RIDES_TL_FINE_ANCHOR_SPECS = (
	('rides-tl-fine-start', 'rides-tl-fine/start', 'ctbk_engine_src:rides_tl_start'),
	('rides-tl-fine-end', 'rides-tl-fine/end', 'ctbk_engine_src:rides_tl_end'),
)


def _mirror_normalized(r2, bucket: str, ym: str, dry_run: bool, dest_prefix: str = 'normalized') -> None:
	"""Server-side copy (within R2) of month `ym`'s consolidated parquet from
	the DVX cache (`.dvc/files/md5/…`, per its `.dvc`) to the plain key
	`<dest_prefix>/<ym>.parquet` the rides Batch factory lists (`normalized/`,
	or a candidate prefix a candidate build reads via `CTBK_NORMALIZED_PREFIX`).
	Up to date = same bytes: R2's single-part ETag is the MD5 DVX tracks
	(a multipart ETag isn't, so fall back to size)."""
	import yaml
	dvc_path = Path(f's3/ctbk/normalized/{ym}.parquet.dvc')
	if not dvc_path.exists():
		raise click.ClickException(f'{dvc_path} not found — has {ym} been consolidated?')
	out = yaml.safe_load(dvc_path.read_text())['outs'][0]
	md5, size = out['md5'], out['size']
	dst = f"{dest_prefix.rstrip('/')}/{ym}.parquet"
	try:
		head = r2.head_object(Bucket=bucket, Key=dst)
		etag = head['ETag'].strip('"')
		have = head['ContentLength']
		current = etag == md5 if '-' not in etag else have == size
	except r2.exceptions.ClientError as e:
		if e.response['Error']['Code'] not in ('404', 'NoSuchKey', 'NotFound'):
			raise
		have, current = None, False
	if current:
		err(f'mirror: r2://{bucket}/{dst} up to date ({size:,} B)')
	elif dry_run:
		err(f'mirror: would copy .dvc/files/md5/{md5[:2]}/{md5[2:]} → {dst} ({size:,} B; have {have})')
	else:
		r2.copy_object(Bucket=bucket, Key=dst, CopySource={'Bucket': bucket, 'Key': f'.dvc/files/md5/{md5[:2]}/{md5[2:]}'})
		err(f'mirror: copied → r2://{bucket}/{dst} ({size:,} B)')


@gbfs.command('normalized-mirror', help='Server-side copy (within R2) of each month\'s consolidated parquet from the DVX cache (per the checked-out `.dvc`s) to `<prefix>/<YM>.parquet`, the plain keys the rides Batch factory reads. Skips months whose mirror already holds the same bytes. Default: every `s3/ctbk/normalized/YYYYMM.parquet.dvc`.')
@option('-d', '--dest-prefix', default='normalized', show_default=True, help='Destination prefix: `normalized` (live, and the public `data.ctbk.dev/normalized/` dataset) or a candidate prefix (e.g. `normalized-next`) a candidate engine build reads via `-e CTBK_NORMALIZED_PREFIX=…` — mirror ALL months there, since the build lists the prefix for available months.')
@option('-n', '--dry-run', is_flag=True, help='Report; copy nothing.')
@argument('yms', metavar='[YM...]', nargs=-1)
def normalized_mirror(dest_prefix: str, dry_run: bool, yms: tuple[str, ...]) -> None:
	yms = yms or tuple(sorted(p.name[:6] for p in Path('s3/ctbk/normalized').glob('[0-9]' * 6 + '.parquet.dvc')))
	r2, bucket = _r2_client(rw=True)
	for ym in yms:
		_mirror_normalized(r2, bucket, ym.replace('-', ''), dry_run, dest_prefix)


def _ym_month(ym: str) -> tuple[str, datetime]:
	"""`YYYYMM` / `YYYY-MM` → (`YYYYMM`, the month's first instant, UTC)."""
	ym = ym.replace('-', '')
	if len(ym) != 6 or not ym.isdigit():
		raise click.BadParameter(f'YM must be YYYYMM or YYYY-MM; got {ym!r}')
	return ym, datetime(int(ym[:4]), int(ym[4:]), 1, tzinfo=timezone.utc)


@gbfs.command('rides-extend', help='Monthly `rides` cadence for one freshly-ingested month: (1) mirror `normalized/<YM>.parquet` from the DVX cache to its plain key, within R2 (the Batch factory lists that prefix); (2) journal the previous month on `rides-start` (spillback refold); (3) `engine submit -f` both anchors on HCCS Batch, capped at the first of the month after YM; (4) canonicalize [prev month, month-end) through each manifest (new hashed keys); (5) `engine register` each manifest into D1; (6) row-group index fill of the new keys (`rgi backfill`) + prune of superseded keys\' entries. Station-map/vocab/canonicalize-map regen for new stations is NOT covered — a canonicalize-map change needs a full-range `engine canonicalize`. Needs HCCS AWS creds (Batch), R2 RW creds, CLOUDFLARE_ACCOUNT_ID, and CTBK_REGISTRY_SECRET.')
@option('-e', '--env', 'env_name', type=click.Choice(['dev', 'prod']), default='prod', show_default=True, help='api worker whose registry proxy registers + indexes + prunes (shared D1).')
@option('-n', '--dry-run', is_flag=True, help='Print planned actions (and engine commands); no writes or submits.')
@argument('ym', metavar='YM')
@click.pass_context
def rides_extend(
	ctx: click.Context,
	env_name: str,
	dry_run: bool,
	ym: str,
) -> None:
	from ctbk.pyramid_cascade.lite import RIDES_GENESIS
	ym, m0 = _ym_month(ym)
	p0 = datetime(m0.year - 1, 12, 1, tzinfo=timezone.utc) if m0.month == 1 else m0.replace(month=m0.month - 1)
	m1 = datetime(m0.year + 1, 1, 1, tzinfo=timezone.utc) if m0.month == 12 else m0.replace(month=m0.month + 1)
	os.environ.setdefault('CTBK_REGISTRY_URL', API_URLS[env_name])
	_use_r2_rw_env()

	# 1. Plain-key mirror: the engine's rides factory discovers months by
	# listing `normalized/` — DVX pushes only content-addressed blobs.
	r2, bucket = _r2_client(rw=True)
	_mirror_normalized(r2, bucket, ym, dry_run)

	# 2. Spillback: prev-month rides that ended in `ym` only became
	# attributable now — invalidate prev month so the start-anchor fill
	# re-ingests it. (End-anchor months are complete on first build.)
	from pyrmts_engine.invalidation import invalidate, load_invalidations
	from ctbk.pyramid_cascade.engine_check import load_pyramid
	pyramid = load_pyramid('rides-start')
	entries, _ = load_invalidations(pyramid)
	if any(e.start == p0 and e.end == m0 for e in entries):
		err(f'invalidate: [{p0:%Y-%m-%d}, {m0:%Y-%m-%d}) already journaled')
	elif dry_run:
		err(f'invalidate: would journal [{p0:%Y-%m-%d}, {m0:%Y-%m-%d}) on rides-start')
	else:
		invalidate(pyramid, (p0, m0))
		err(f'invalidate: journaled [{p0:%Y-%m-%d}, {m0:%Y-%m-%d}) on rides-start')

	# 3. Fill only through the published source month. An uncapped min-cover
	# can choose a long shard spanning that month and unpublished next-month
	# source; deferring the whole shard then leaves published days uncovered.
	# The cap selects shorter boundary shards while preserving long history.
	# R2 creds come from the job def's Secrets Manager refs.
	range_ = f'{RIDES_GENESIS:%Y-%m-%d}/{m1:%Y-%m-%d}'
	for config_name, prefix, factory in RIDES_ANCHOR_SPECS:
		rc = _engine_submit(config_name, scratch_prefix=prefix, fill=True, range_=range_, source_spec=factory, watch=True, dry_run=dry_run)
		if rc:
			raise click.ClickException(f'{config_name} fill failed (rc={rc})')

	# 4–5. Materialize `c:` rows on the new shards (and the spillback
	# rebuilds), then point D1 at the resulting hashed keys.
	span = f'{p0:%Y-%m-%dT%H:%M}/{m1:%Y-%m-%dT%H:%M}'
	for config_name, prefix, _ in RIDES_ANCHOR_SPECS:
		ctx.invoke(gbfs_engine_canonicalize, config_name=config_name, range_=span, workers=4, dry_run=dry_run)
		manifest = f's3://{bucket}/{prefix}/manifest.jsonl'
		if dry_run:
			err(f'register: would sync {manifest} → D1')
		else:
			ctx.invoke(gbfs_engine_register, manifest=manifest)

	# 6. Index the new keys' row groups, so their first requests skip the
	# footer path; drop the superseded keys' entries (every hashed rewrite
	# orphans its predecessor's — 2026-09-25 D1-full).
	pyramids = tuple(c for c, _, _ in RIDES_ANCHOR_SPECS)
	ctx.invoke(gbfs_rgi_backfill, env_name=env_name, dry_run=dry_run, pyramids=pyramids)
	if dry_run:
		err('rgi: would prune the index entries of superseded keys')
	else:
		ctx.invoke(gbfs_rgi_prune, env_name=env_name, limit=25)

	err(f'rides extended through {ym}. Not covered: station-map/vocab/canonicalize-map regen for new stations.')


@gbfs.command('rides-tl-extend', help='Monthly `rides-tl` cadence (`specs/timelapse-map.md` P4) for one freshly-ingested month: `engine submit -R -f` both time-first anchors on HCCS Batch, capped at the first of the month after YM (fill mode builds only the missing shards; the cap keeps the tip closed — an uncapped fill would reach "now" and build open periods), then `engine watch` the two jobs together. No canonicalize pass (`/api/tl` folds merged `s:` leaves at serve time until `TL_CANONICALIZED=1`) and no D1 registration (`/api/tl` resolves shards from `manifest.jsonl`). Runs after `rides-extend`, which mirrors `normalized/<YM>.parquet` to the plain key the factory lists. Needs HCCS AWS creds (Batch); R2 creds come from the job def.')
@option('-f/-F', '--fine/--no-fine', default=True, help='Minute-first serving cadence (default); -F selects the legacy hourly prefix.')
@option('-n', '--dry-run', is_flag=True, help='Print repair, submits, and finality publication; no writes.')
@option('-t', '--timeout', type=float, default=3600, show_default=True, help='`engine watch` deadline, seconds (both anchors run concurrently).')
@argument('ym', metavar='YM')
@click.pass_context
def rides_tl_extend(
	ctx: click.Context,
	fine: bool,
	dry_run: bool,
	timeout: float,
	ym: str,
) -> None:
	from ctbk.pyramid_cascade.engine_check import config_rg_size
	from ctbk.pyramid_cascade.lite import RIDES_GENESIS
	ym, m0 = _ym_month(ym)
	m1 = datetime(m0.year + 1, 1, 1, tzinfo=timezone.utc) if m0.month == 12 else m0.replace(month=m0.month + 1)
	if not Path(f's3/ctbk/normalized/{ym}.parquet.dvc').exists():
		raise click.ClickException(f's3/ctbk/normalized/{ym}.parquet.dvc not found — has {ym} been consolidated?')
	from ctbk.pyramid_cascade.engine_check import load_pyramid
	from pyrmts_engine.invalidation import invalidate, load_invalidations
	specs = RIDES_TL_FINE_ANCHOR_SPECS if fine else RIDES_TL_ANCHOR_SPECS
	p0 = datetime(m0.year - 1, 12, 1, tzinfo=timezone.utc) if m0.month == 1 else m0.replace(month=m0.month - 1)
	if dry_run:
		err(f'invalidate: would journal [{p0:%Y-%m-%d}, {m0:%Y-%m-%d}) on {specs[0][0]}')
	else:
		_use_r2_rw_env()
		pyramid = load_pyramid(specs[0][0])
		entries, _ = load_invalidations(pyramid)
		if not any(e.start == p0 and e.end == m0 for e in entries):
			invalidate(pyramid, (p0, m0))
		err(f'invalidate: [{p0:%Y-%m-%d}, {m0:%Y-%m-%d}) journaled on {specs[0][0]}')
	range_ = f'{RIDES_GENESIS:%Y-%m-%d}/{m1:%Y-%m-%d}'
	job_ids = []
	for config_name, prefix, factory in specs:
		cmd = _engine_submit_cmd(
			config_name,
			scratch_prefix=prefix, fill=True, range_=range_, source_spec=factory,
			rg_size=config_rg_size(config_name, ENGINE_RG_SIZE),
		)
		if dry_run:
			print(' '.join(_redact_cmd(cmd)))
		else:
			job_ids.append(_engine_submit_job(cmd))
	if dry_run:
		err('watch: would poll both jobs to completion (`ctbk gbfs engine watch`)')
		return
	ctx.invoke(gbfs_engine_watch, interval=20, timeout=timeout, job_ids=tuple(job_ids))
	ctx.invoke(gbfs_engine_tl_finalize, fine=fine, dry_run=False, ym=ym)
	err(f'rides-tl extended through {ym}.')


# ─── pyrmts-engine validation (specs/pyrmts-engine-validation.md) ──────


@gbfs.group('engine', help='pyrmts-engine `build_local` validation: scratch-prefix rebuilds + content compare vs the Lambda fan-out build.')
def gbfs_engine() -> None:
	pass


def _engine_range(aligned: str | None, range_: str | None, config_name: str | None = None) -> tuple[datetime, datetime]:
	"""`-a DUR[:N]` or `-r [FROM]/TO` → (from, to). An omitted FROM is the
	config's genesis: `RIDES_GENESIS` for the rides anchors, else `AVAIL_GENESIS`."""
	from ctbk.pyramid_cascade.engine_check import _rides_anchor, aligned_range
	from ctbk.pyramid_cascade.lite import AVAIL_GENESIS, RIDES_GENESIS
	if (aligned is None) == (range_ is None):
		raise click.UsageError('exactly one of -a/--aligned or -r/--range is required')
	if aligned is not None:
		dur, _, n = aligned.partition(':')
		return aligned_range(dur, int(n or 1))
	from_s, _, to_s = range_.partition('/')
	genesis = RIDES_GENESIS if config_name is not None and _rides_anchor(config_name) else AVAIL_GENESIS
	from_ = datetime.fromisoformat(from_s).replace(tzinfo=timezone.utc) if from_s else genesis
	to = datetime.fromisoformat(to_s).replace(tzinfo=timezone.utc)
	return from_, to


@gbfs_engine.command('build', help='Run `build_local` over the range, writing to the scratch prefix + JSONL manifest (never serving keys, never D1).')
@option('-a', '--aligned', default=None, help='Smoke range: DUR[:N] = first N epoch-aligned DUR periods after genesis (e.g. `16d`, `2d:4`).')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-m', '--manifest', default=None, help='JSONL manifest path [default: tmp/engine-check-manifest.jsonl].')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
@option('-r', '--range', 'range_', default=None, help='Half-open build range `[FROM]/TO` (UTC ISO; FROM defaults to genesis).')
@option('-s', '--source', 'source_rung', default='1m@2d', show_default=True, help='Materialized rung to read, `tier@shard_dur` — or `raw` to build from the daily status parquets (LU-attributed; engine writes every rung incl. /1m).')
@option('-v', '--verbose', is_flag=True, help='Per-flush progress on stderr.')
@option('-w', '--window', default='12h', show_default=True, help='Streaming window Duration (memory dial).')
def gbfs_engine_build(
	aligned: str | None,
	config_name: str,
	manifest: str | None,
	scratch_prefix: str | None,
	range_: str | None,
	source_rung: str,
	verbose: bool,
	window: str,
) -> None:
	from ctbk.pyramid_cascade.engine_check import DEFAULT_MANIFEST, run_build
	time_range = _engine_range(aligned, range_, config_name)
	raw = source_rung == 'raw'
	source_tier, _, source_shard = ('', '', '') if raw else source_rung.partition('@')
	err(f'range: {time_range[0].isoformat()} → {time_range[1].isoformat()}')
	result = run_build(
		config_name,
		time_range,
		scratch_prefix=scratch_prefix or f'{config_name}-engine-check',
		manifest=manifest or DEFAULT_MANIFEST,
		**({'raw': True} if raw else {'source_tier': source_tier, 'source_shard': source_shard}),
		window=window,
		verbose=verbose,
	)
	print(result.summary())


@gbfs_engine.command('compare', help='Content-compare every manifest shard vs the fan-out build at the same key suffix (parsed long-form equality).')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-d', '--detail', is_flag=True, help='Per-shard line for every diff/missing.')
@option('-L', '--limit', type=int, default=None, help='Only compare the first N manifest keys.')
@option('-m', '--manifest', default=None, help='JSONL manifest path [default: tmp/engine-check-manifest.jsonl].')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
def gbfs_engine_compare(
	config_name: str,
	detail: bool,
	limit: int | None,
	manifest: str | None,
	scratch_prefix: str | None,
) -> None:
	from ctbk.pyramid_cascade.engine_check import DEFAULT_MANIFEST, compare_shards
	buckets = compare_shards(
		config_name,
		scratch_prefix=scratch_prefix or f'{config_name}-engine-check',
		manifest=manifest or DEFAULT_MANIFEST,
		limit=limit,
		detail=detail,
	)
	for name, keys in buckets.items():
		print(f'{name}: {len(keys)}')
	if buckets['diff'] or buckets['missing']:
		sys.exit(1)


@gbfs_engine.command('slot-compare', help='Content-compare two manifests of one real prefix slot by slot (a content-hashed rebuild writes every slot at a new key, so `compare`\'s key matching can\'t pair them): the gate before `engine register`-ing a full rebuild\'s manifest. Exit 1 on any diff or unpaired slot.')
@option('-C', '--config', 'config_name', required=True, help='Pyramid config basename under configs/pyramids/ (e.g. rides-start).')
@option('-d', '--detail', is_flag=True, help='Per-shard line for every diff.')
@option('-j', '--workers', type=int, default=8, show_default=True, help='Parallel shard pairs.')
@argument('old_name', metavar='OLD')
@argument('new_name', metavar='NEW')
def gbfs_engine_slot_compare(config_name: str, detail: bool, workers: int, old_name: str, new_name: str) -> None:
	from ctbk.pyramid_cascade.engine_check import compare_manifests_by_slot
	_use_r2_rw_env()
	buckets = compare_manifests_by_slot(config_name, old_name, new_name, workers=workers, detail=detail)
	for name, keys in buckets.items():
		print(f'{name}: {len(keys)}')
		if name.startswith('only_'):
			for k in keys:
				print(f'  {k}')
	if buckets['diff'] or buckets['only_new'] or buckets['only_old']:
		sys.exit(1)


@gbfs_engine.command('config', help='Emit the merged-ladder config YAML re-keyed under the scratch prefix (what a scratch/Batch build consumes). With -R, emit it at its own real prefix (standing up a new prod pyramid).')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-o', '--out', default=None, help='Write to this local path instead of stdout.')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
@option('-R', '--real', is_flag=True, help='No re-key: merged config at the config\'s own prefix (refused for the live-serving pyramid).')
@option('-u', '--upload', is_flag=True, help='PUT to r2://<bucket>/<prefix>/config.yaml.')
def gbfs_engine_config(
	config_name: str,
	out: str | None,
	scratch_prefix: str | None,
	real: bool,
	upload: bool,
) -> None:
	from ctbk.pyramid_cascade.engine_check import config_prefix, merged_yaml, scratch_yaml
	if real:
		# The tick Lambda + FE currently serve `avail` (v3); a real-prefix
		# config for it would let a Batch build overwrite serving keys.
		if config_name == 'avail':
			raise click.ClickException('refusing -R for the live-serving pyramid (avail)')
		if scratch_prefix is not None:
			raise click.UsageError('-R and -p are mutually exclusive')
		yml = merged_yaml(config_name)
		prefix = config_prefix(yml)
	else:
		prefix = scratch_prefix or f'{config_name}-engine-check'
		yml = scratch_yaml(config_name, prefix)
	if out:
		Path(out).write_text(yml)
		err(f'wrote {out}')
	if upload:
		client, bucket = _r2_client()
		key = f'{prefix}/config.yaml'
		client.put_object(Bucket=bucket, Key=key, Body=yml.encode(), ContentType='application/yaml')  # type: ignore[attr-defined]
		err(f'→ r2://{bucket}/{key} ({len(yml):,} B)')
	if not (out or upload):
		print(yml, end='')


@gbfs_engine.command('seed', help='Reset the scratch prefix for an engine build: wipe it, server-side-copy the source rung from the real prefix, upload the scratch config.')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-n', '--dry-run', is_flag=True, help='Print planned deletes/copies without executing.')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
@option('-s', '--source', 'source_rung', default='1m@2d', show_default=True, help='Materialized rung to seed, `tier@shard_dur`.')
def gbfs_engine_seed(
	config_name: str,
	dry_run: bool,
	scratch_prefix: str | None,
	source_rung: str,
) -> None:
	from ctbk.pyramid_cascade.engine_check import config_prefix, merged_yaml, scratch_yaml
	prefix = scratch_prefix or f'{config_name}-engine-check'
	yml = scratch_yaml(config_name, prefix)  # also guards prefix != real
	real = config_prefix(merged_yaml(config_name))
	tier, _, dur = source_rung.partition('@')
	client, bucket = _r2_client()
	paginator = client.get_paginator('list_objects_v2')  # type: ignore[attr-defined]

	def list_keys(pfx: str) -> list[str]:
		return [
			c['Key']
			for page in paginator.paginate(Bucket=bucket, Prefix=pfx)
			for c in page.get('Contents') or []
		]

	old = list_keys(f'{prefix}/')
	src_keys = list_keys(f'{real}/{tier}/{dur}/')
	if not src_keys:
		raise click.ClickException(f'no source shards under {real}/{tier}/{dur}/')
	if dry_run:
		err(f'would delete {len(old)} keys under {prefix}/, copy {len(src_keys)} {tier}@{dur} shards, upload config')
		return
	for i in range(0, len(old), 1000):
		batch = old[i:i + 1000]
		client.delete_objects(Bucket=bucket, Delete={'Objects': [{'Key': k} for k in batch]})  # type: ignore[attr-defined]
	err(f'deleted {len(old)} keys under {prefix}/')
	for key in src_keys:
		dest = key.replace(f'{real}/', f'{prefix}/', 1)
		client.copy_object(Bucket=bucket, Key=dest, CopySource={'Bucket': bucket, 'Key': key})  # type: ignore[attr-defined]
	err(f'copied {len(src_keys)} {tier}@{dur} shards → {prefix}/{tier}/{dur}/')
	client.put_object(Bucket=bucket, Key=f'{prefix}/config.yaml', Body=yml.encode(), ContentType='application/yaml')  # type: ignore[attr-defined]
	err(f'uploaded {prefix}/config.yaml')


# Default engine build row-group size (`engine submit -g`); `engine
# canonicalize` rewrites with the same layout (`_engine_sort`).
ENGINE_RG_SIZE = 2048


def _engine_sort(config_name: str) -> str:
	"""The shard sort a Batch build uses (`pyrmts-engine batch submit -s`):
	`cell,dt,…` for the rides pyramids, `dt,cell` for the `rides-tl-*`
	transposes, `s2_cell,dt` otherwise (`engine_check.engine_sort_cols`)."""
	from ctbk.pyramid_cascade.engine_check import engine_sort_cols
	return ','.join(engine_sort_cols(config_name))


@gbfs_engine.command('canonicalize', help='Materialize a pyramid\'s `c:` identity-rollup rows (`pyrmts-engine canonicalize`) over every built shard in the range — the P3c pass, re-run after an id-map change or a rebuild. Content-hashed keyTemplate: shards resolve through the prefix\'s build manifest, rewrites land at new keys and append there; follow with `ctbk gbfs engine register` (swap D1 rows to them). Hashless: rewrites in place; follow with `ctbk gbfs lambda reconcile -C <config> -f` (bump `written_at`; else RG-manifest fills describe the old bytes). R2 creds from `R2_RW_*` (else `R2_*`); endpoint from `CLOUDFLARE_ACCOUNT_ID`.')
@option('-C', '--config', 'config_name', required=True, help='Pyramid config basename under configs/pyramids/ (e.g. rides-start).')
@option('-g', '--rg-size', type=int, default=None, help='Rewrite row-group size (the build\'s `engine submit -g`; default: the config\'s `defaults.rg_size`, else 2048). pyrmts ≥ 40e0cf2 otherwise reads the shard\'s stamped layout, falling back to its first RG\'s size — wrong for shards a pre-40e0cf2 canonicalize collapsed to one RG.')
@option('-i', '--index', 'manifest_name', default='manifest.jsonl', show_default=True, help='Manifest object name under the prefix (a content-hashed template resolves shards through it, and appends rewrites to it).')
@option('-j', '--workers', type=int, default=16, show_default=True, help='Parallel shard workers.')
@option('-m', '--map', 'map_path', default='s3/ctbk/stations/station-canonicalize-map.json', show_default=True, help='Local id-map override (else the config\'s declared bucket key).')
@option('-n', '--dry-run', is_flag=True, help='Print the command; run nothing.')
@option('-r', '--range', 'range_', default=None, help='Half-open `[FROM]/TO` (UTC ISO) [default: genesis → now].')
def gbfs_engine_canonicalize(
	config_name: str,
	rg_size: int | None,
	manifest_name: str,
	workers: int,
	map_path: str,
	dry_run: bool,
	range_: str | None,
) -> None:
	from pyrmts import parse_pyramid_yaml
	from pyrmts.keys import template_has_hash
	from ctbk.pyramid_cascade.engine_check import config_prefix, config_rg_size, merged_yaml
	if rg_size is None:
		rg_size = config_rg_size(config_name, ENGINE_RG_SIZE)
	from_, to = _engine_range(None, range_ or f'/{datetime.now(timezone.utc):%Y-%m-%dT%H:%M}', config_name)
	root = Path(__file__).parents[1]
	config_yaml = merged_yaml(config_name)
	cfg = parse_pyramid_yaml(config_yaml)
	hashed = template_has_hash(cfg.keyTemplate)
	manifest = f's3://{cfg.storage["bucket"]}/{config_prefix(config_yaml)}/{manifest_name}'
	cmd = [
		str(Path(sys.executable).parent / 'pyrmts-engine'), 'canonicalize',
		'-r', f'{from_:%Y-%m-%dT%H:%M}/{to:%Y-%m-%dT%H:%M}',
		'-m', str(root / map_path),
		'-j', str(workers),
		'-g', str(rg_size),
		'-s', _engine_sort(config_name),
	]
	if hashed:
		cmd += ['-i', manifest, '-n', config_name]
	cmd += [str(root / 'configs' / 'pyramids' / f'{config_name}.yaml')]
	if dry_run:
		print(' '.join(cmd))
		return
	env = dict(os.environ)
	for k in ('ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'):
		if v := os.environ.get(f'R2_RW_{k}'):
			env[f'R2_{k}'] = v
	acct = os.environ.get('CLOUDFLARE_ACCOUNT_ID')
	if not (acct and env.get('R2_ACCESS_KEY_ID') and env.get('R2_SECRET_ACCESS_KEY')):
		raise click.ClickException('need CLOUDFLARE_ACCOUNT_ID + R2_RW_* (or R2_*) creds')
	env.setdefault('R2_ENDPOINT_URL', f'https://{acct}.r2.cloudflarestorage.com')
	# The engine opens an s3:// manifest through generic S3Storage, whose
	# AWS_* variables take priority over R2_*. Keep the caller's Batch/OIDC
	# credentials intact and select R2 for both storage paths in this child.
	env.update(
		AWS_ACCESS_KEY_ID=env['R2_ACCESS_KEY_ID'],
		AWS_SECRET_ACCESS_KEY=env['R2_SECRET_ACCESS_KEY'],
		AWS_ENDPOINT_URL=env['R2_ENDPOINT_URL'],
	)
	for name in ('AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE'):
		env.pop(name, None)
	rc = subprocess.run(cmd, env=env).returncode
	if rc:
		raise click.ClickException(f'{config_name}: pyrmts-engine canonicalize failed (rc={rc})')
	if hashed:
		err(f'next: `ctbk gbfs engine register {manifest}` (swap D1 rows to the rewritten keys)')
	else:
		err(f'next: `ctbk gbfs lambda reconcile -C {config_name} -f` (shards rewrote in place; bump `written_at`)')


# Real prefixes `engine wipe -R` may delete: pyramids built but not yet
# serving prod (the `rides/` re-key, read only by the dev worker until the
# P4 cutover — drop them from this set then).
WIPEABLE_REAL_CONFIGS = {'rides-start', 'rides-end'}


@gbfs_engine.command('wipe', help='Delete a pyramid prefix\'s shards + manifest (keeping `config.yaml`), so a following `engine submit -f` rebuilds everything — `-f` only fills gaps, so a source-logic change needs this first. D1 registry rows are left as-is (re-registered with fresh `written_at` by `gbfs lambda reconcile` after the rebuild).')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-n', '--dry-run', is_flag=True, help='Print what would be deleted; delete nothing.')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
@option('-R', '--real', is_flag=True, help=f'Wipe the config\'s own prefix; only for not-yet-serving pyramids ({", ".join(sorted(WIPEABLE_REAL_CONFIGS))}).')
def gbfs_engine_wipe(
	config_name: str,
	dry_run: bool,
	scratch_prefix: str | None,
	real: bool,
) -> None:
	from ctbk.pyramid_cascade.engine_check import config_prefix, merged_yaml
	if real:
		if config_name not in WIPEABLE_REAL_CONFIGS:
			raise click.ClickException(f'refusing -R wipe of {config_name!r}: not in WIPEABLE_REAL_CONFIGS')
		if scratch_prefix is not None:
			raise click.UsageError('-R and -p are mutually exclusive')
		prefix = config_prefix(merged_yaml(config_name))
	else:
		prefix = scratch_prefix or f'{config_name}-engine-check'
	client, bucket = _r2_client(rw=True)
	paginator = client.get_paginator('list_objects_v2')  # type: ignore[attr-defined]
	keep = f'{prefix}/config.yaml'
	doomed = [
		(c['Key'], c['Size'])
		for page in paginator.paginate(Bucket=bucket, Prefix=f'{prefix}/')
		for c in page.get('Contents') or []
		if c['Key'] != keep
	]
	n_shards = sum(k.endswith('.parquet') for k, _ in doomed)
	others = sorted(k for k, _ in doomed if not k.endswith('.parquet'))
	size = sum(sz for _, sz in doomed)
	err(f'{prefix}/: {n_shards} shards + {len(others)} other ({", ".join(others) or "-"}), {size / 1e9:.2f} GB; keeping {keep}')
	if dry_run:
		return
	keys = [k for k, _ in doomed]
	for i in range(0, len(keys), 1000):
		client.delete_objects(Bucket=bucket, Delete={'Objects': [{'Key': k} for k in keys[i:i + 1000]]})  # type: ignore[attr-defined]
	err(f'deleted {len(keys)} keys under {prefix}/')


# R2 creds for engine jobs: Secrets Manager names (`infra/aws_hccs.py`) → the
# container env vars they populate.
ENGINE_R2_SECRETS = {
	'R2_ACCESS_KEY_ID': 'ctbk/r2-access-key-id',
	'R2_SECRET_ACCESS_KEY': 'ctbk/r2-secret-access-key',
}


BATCH_LIVE_STATUSES = {'SUBMITTED', 'PENDING', 'RUNNABLE', 'STARTING', 'RUNNING'}


@gbfs_engine.command('watch', help='Poll AWS Batch jobs (ids from `engine submit`) until none is still queued or running; one status line per poll. Exits nonzero if any job FAILED.')
@option('-i', '--interval', type=float, default=20, show_default=True, help='Seconds between polls.')
@option('-t', '--timeout', type=float, default=3600, show_default=True, help='Give up after this many seconds (exit 2).')
@argument('job_ids', nargs=-1, required=True)
def gbfs_engine_watch(interval: float, timeout: float, job_ids: tuple[str, ...]) -> None:
	import boto3
	batch = boto3.client('batch', region_name='us-east-1')
	deadline = time.monotonic() + timeout
	while True:
		jobs = batch.describe_jobs(jobs=list(job_ids))['jobs']
		by_id = {j['jobId']: j for j in jobs}
		line = ' · '.join(f"{by_id[i]['jobName']} {by_id[i]['status']}" if i in by_id else f'{i} ?' for i in job_ids)
		err(f'{datetime.now(timezone.utc):%H:%M:%S} {line}')
		if not any(j['status'] in BATCH_LIVE_STATUSES for j in jobs):
			break
		if time.monotonic() > deadline:
			err('timeout')
			sys.exit(2)
		time.sleep(interval)
	for j in jobs:
		if j['status'] != 'SUCCEEDED':
			err(f"{j['jobName']}: {j['status']} — {j.get('statusReason')}")
	if any(j['status'] != 'SUCCEEDED' for j in jobs):
		sys.exit(1)


@gbfs_engine.command('jobdef', help='Register a new `pyrmts-engine` job-definition revision: latest revision\'s properties with the container image swapped (creds/env copied wholesale, never read).')
@option('-n', '--dry-run', is_flag=True, help='Print current + new image; no registration.')
@option('-s', '--r2-secrets', is_flag=True, help='Source the R2 creds from Secrets Manager (`ctbk/r2-*`, by ARN in the current account) — dropping any plaintext copies from `environment`. Seed once; later revisions copy the `secrets` block forward.')
@argument('image', metavar='IMAGE')
def gbfs_engine_jobdef(dry_run: bool, r2_secrets: bool, image: str) -> None:
	import boto3
	batch = boto3.client('batch', region_name='us-east-1')
	defs = batch.describe_job_definitions(jobDefinitionName='pyrmts-engine', status='ACTIVE')['jobDefinitions']
	latest = max(defs, key=lambda d: d['revision'])
	props = latest['containerProperties']
	err(f"rev {latest['revision']}: {props['image']}")
	if r2_secrets:
		sm = boto3.client('secretsmanager', region_name='us-east-1')
		arns = {var: sm.describe_secret(SecretId=name)['ARN'] for var, name in ENGINE_R2_SECRETS.items()}
		props['environment'] = [e for e in props.get('environment', []) if e['name'] not in arns]
		props['secrets'] = [s for s in props.get('secrets', []) if s['name'] not in arns] + [
			{'name': var, 'valueFrom': arn} for var, arn in arns.items()
		]
		err(f"secrets: {sorted(s['name'] for s in props['secrets'])}")
	if dry_run:
		err(f'would register: {image}')
		return
	props['image'] = image
	out = batch.register_job_definition(
		jobDefinitionName='pyrmts-engine',
		type='container',
		containerProperties=props,
		platformCapabilities=latest.get('platformCapabilities', ['FARGATE']),
	)
	err(f"registered rev {out['revision']}: {image}")


def _engine_submit_cmd(
	config_name: str,
	*,
	aligned: str | None = None,
	mem_budget: str | None = None,
	close_chunk: str | None = None,
	envs: tuple[str, ...] = (),
	fill: bool = False,
	rg_size: int = ENGINE_RG_SIZE,
	workers: int | None = None,
	max_inflight: int | None = None,
	close_workers: int | None = None,
	memory: int | None = None,
	manifest_name: str = 'manifest.jsonl',
	max_missing: float | None = None,
	scratch_prefix: str | None = None,
	range_: str | None = None,
	source_rung: str = '1m',
	resume: bool = False,
	vcpus: int | None = None,
	watch: bool = False,
	window: str = '12h',
	source_spec: str | None = None,
	ignore_invalidations: bool = False,
	on_demand: bool = False,
) -> list[str]:
	"""The `pyrmts-engine batch submit` command for one build."""
	prefix = scratch_prefix or f'{config_name}-engine-check'
	bucket = os.environ.get('R2_BUCKET', 'ctbk')
	from ctbk.pyramid_cascade.engine_check import _rides_anchor
	sort = _engine_sort(config_name)
	cmd = [
		'pyrmts-engine', 'batch', 'submit',
		# Batch job names reject '/' (multi-segment prefixes like
		# `rides/start`); manifest + config paths keep the real prefix.
		'-n', prefix.replace('/', '-'),
		'-w', window,
		'-g', str(rg_size),
		'-s', sort,
		'-m', f's3://{bucket}/{prefix}/{manifest_name}',
	]
	if fill and aligned is None and range_ is None:
		# Genesis→now defaulting is ctbk's job — the engine has no genesis
		# knowledge and keeps `-r` required even under `-f`.
		from ctbk.pyramid_cascade.lite import AVAIL_GENESIS, RIDES_GENESIS
		from_ = RIDES_GENESIS if _rides_anchor(config_name) else AVAIL_GENESIS
		to = datetime.now(timezone.utc)
	else:
		from_, to = _engine_range(aligned, range_, config_name)
	cmd += ['-r', f'{from_.strftime("%Y-%m-%dT%H:%M")}/{to.strftime("%Y-%m-%dT%H:%M")}']
	if fill:
		cmd += ['-f']
	if ignore_invalidations:
		cmd += ['-I']
	if source_spec is not None:
		cmd += ['-x', source_spec]
	else:
		tier, _, dur = source_rung.partition('@')
		cmd += ['-t', tier]
		if dur:
			cmd += ['-d', dur]
	if max_missing is not None:
		cmd += ['--max-missing', str(max_missing)]
	if resume:
		cmd += ['-u']
	if mem_budget is not None:
		cmd += ['-b', mem_budget]
	if workers is not None:
		cmd += ['--workers', str(workers)]
	if max_inflight is not None:
		cmd += ['-K', str(max_inflight)]
	if close_workers is not None:
		cmd += ['-C', str(close_workers)]
	if close_chunk is not None:
		cmd += ['-c', close_chunk]
	if memory is not None:
		cmd += ['-M', str(memory)]
	if vcpus is not None:
		cmd += ['-V', str(vcpus)]
	for e in envs:
		cmd += ['-e', e]
	if on_demand:
		cmd += ['-O']
	if watch:
		cmd += ['-W']
	cmd += [f's3://{bucket}/{prefix}/config.yaml']
	return cmd


def _redact_cmd(cmd: list[str]) -> list[str]:
	"""`-e NAME=VALUE` args with KEY/SECRET names shown as `NAME=<redacted>`."""
	return [re.sub(r'^([A-Z0-9_]*(?:KEY|SECRET)[A-Z0-9_]*)=.+', r'\1=<redacted>', a) for a in cmd]


def _engine_submit(config_name: str, *, dry_run: bool = False, **kwargs) -> int:
	"""Build + run the `pyrmts-engine batch submit` command; returns its
	exit code (0 for dry-run, which prints the command instead)."""
	cmd = _engine_submit_cmd(config_name, **kwargs)
	if dry_run:
		print(' '.join(_redact_cmd(cmd)))
		return 0
	return subprocess.run(cmd).returncode


def _engine_submit_job(cmd: list[str]) -> str:
	"""Run a `pyrmts-engine batch submit` (without `-W`) and return the Batch
	job id it prints on stdout; its progress lines pass through on stderr."""
	proc = subprocess.run(cmd, stdout=subprocess.PIPE, text=True)
	name = cmd[cmd.index('-n') + 1]
	if proc.returncode:
		raise click.ClickException(f'{name}: pyrmts-engine batch submit failed (rc={proc.returncode})')
	lines = [l.strip() for l in proc.stdout.splitlines() if l.strip()]
	if not lines:
		raise click.ClickException(f'{name}: pyrmts-engine batch submit printed no job id')
	return lines[-1]


@gbfs_engine.command('submit', help='Submit an engine build of the scratch prefix to AWS Batch (`pyrmts-engine batch submit` passthrough with the standard ctbk args).')
@option('-a', '--aligned', default=None, help='Smoke range: DUR[:N] = first N epoch-aligned DUR periods after genesis.')
@option('-b', '--mem-budget', default=None, help='Window-admission byte budget, e.g. 24g (build -b; default: the submitter pins 70% of the job memory — `-M`, else the job definition\'s).')
@option('-C', '--config', 'config_name', default='avail-v4', show_default=True, help='Pyramid config basename under configs/pyramids/.')
@option('-c', '--close-chunk', default=None, help='Target combined-long bytes per close chunk, e.g. 1g (build -c).')
@option('-e', '--env', 'envs', multiple=True, help='Extra container env var NAME=VALUE (repeatable).')
@option('-f', '--fill', is_flag=True, help='Declarative gap-fill: diff expected min-cover vs actual storage, build only missing (build -f; range optional, defaults genesis→now). See pyrmts specs/engine-fill-mode.md.')
@option('-g', '--rg-size', type=int, default=None, help='Output-shard parquet row-group size (default: the config\'s `defaults.rg_size`, else 2048).')
@option('-I', '--ignore-invalidations', is_flag=True, help='With -f: ignore (don\'t consume or prune) the prefix\'s invalidation journal (build -I) — for a candidate build into its own manifest, which must leave the live build\'s pending repairs alone.')
@option('-j', '--workers', type=int, default=None, help='Window-worker threads (build -j; default: job vCPUs).')
@option('-K', '--max-inflight', type=int, default=None, help='Max windows in flight past the watermark (build -K).')
@option('-k', '--close-workers', type=int, default=None, help='Concurrent close computations (build -C).')
@option('-M', '--memory', type=int, default=None, help='Override job memory MiB (e.g. 122880 needs -V 16).')
@option('-m', '--manifest', 'manifest_name', default='manifest.jsonl', show_default=True, help='Manifest object name under the scratch prefix.')
@option('-n', '--dry-run', is_flag=True, help='Print the submit command without running it.')
@option('-O', '--on-demand', is_flag=True, help='Submit to the on-demand queue `pyrmts-engine-od` (Fargate, ~3.3× Spot\'s price): no Spot reclaims, for long fills.')
@option('-p', '--prefix', 'scratch_prefix', default=None, help='Scratch key prefix [default: <config>-engine-check].')
@option('-R', '--real', is_flag=True, help='Build at the config\'s own prefix (not a scratch prefix; refused for `avail`); rides configs default `-x` to their `ctbk_engine_src:rides_<anchor>` factory. The job def supplies R2 creds (Secrets Manager refs, `engine jobdef -s`).')
@option('-r', '--range', 'range_', default=None, help='Half-open build range `[FROM]/TO` (UTC ISO; FROM defaults to genesis).')
@option('-s', '--source', 'source_rung', default='1m', show_default=True, help='Source tier, `tier` (min-cover: read the tier as stored) or `tier@shard_dur` (pin one rung, e.g. seeded scratch).')
@option('-t', '--max-missing', type=float, default=None, help='Fraction of source periods allowed to be absent before the build fails (build --max-missing). An uncapped `-f` fill expects a cover reaching `now`, so the in-progress month\'s unpublished source is a legitimate miss. Open/future periods no longer count (either side of the ratio) unless `--strict-open-periods`, so the in-progress month needs no tolerance. NOTE the denominator is the sources THIS fill reads, not all history: a gap-fill touching 8 closed source months fails at 1/8=0.125.')
@option('-u', '--resume', is_flag=True, help='Skip shards already in the manifest (resume after a Spot reclaim).')
@option('-V', '--vcpus', type=int, default=None, help='Override job vCPUs.')
@option('-W', '--watch', is_flag=True, help='Tail the job log stream; exit with its status.')
@option('-w', '--window', default='12h', show_default=True, help='Streaming window Duration (memory dial).')
@option('-x', '--source-factory', 'source_spec', default=None, help='Source factory module:attr (needs an app-derived image; overrides -s).')
def gbfs_engine_submit(
	aligned: str | None,
	mem_budget: str | None,
	config_name: str,
	close_chunk: str | None,
	envs: tuple[str, ...],
	fill: bool,
	rg_size: int | None,
	ignore_invalidations: bool,
	workers: int | None,
	max_inflight: int | None,
	close_workers: int | None,
	memory: int | None,
	manifest_name: str,
	dry_run: bool,
	on_demand: bool,
	scratch_prefix: str | None,
	real: bool,
	range_: str | None,
	source_rung: str,
	max_missing: float | None,
	resume: bool,
	vcpus: int | None,
	watch: bool,
	window: str,
	source_spec: str | None,
) -> None:
	if rg_size is None:
		from ctbk.pyramid_cascade.engine_check import config_rg_size
		rg_size = config_rg_size(config_name, ENGINE_RG_SIZE)
	if real:
		from ctbk.pyramid_cascade.engine_check import _rides_anchor, config_prefix, merged_yaml
		if config_name == 'avail':
			raise click.ClickException('refusing -R for the live-serving pyramid (avail)')
		if scratch_prefix is not None:
			raise click.UsageError('-R and -p are mutually exclusive')
		scratch_prefix = config_prefix(merged_yaml(config_name))
		if source_spec is None and _rides_anchor(config_name):
			# The anchor's factory from the spec tables — `rides_tl_*` for the
			# time-first transposes, not the `rides_*` their anchor alone names.
			source_spec = {c: f for c, _, f in RIDES_ANCHOR_SPECS + RIDES_TL_ANCHOR_SPECS + RIDES_TL_FINE_ANCHOR_SPECS}[config_name]
	sys.exit(_engine_submit(
		config_name,
		aligned=aligned, mem_budget=mem_budget, close_chunk=close_chunk, envs=envs,
		fill=fill, rg_size=rg_size, workers=workers, max_inflight=max_inflight,
		close_workers=close_workers, memory=memory, manifest_name=manifest_name,
		dry_run=dry_run, on_demand=on_demand, scratch_prefix=scratch_prefix, range_=range_,
		source_rung=source_rung, max_missing=max_missing, resume=resume, vcpus=vcpus,
		watch=watch, window=window, source_spec=source_spec,
		ignore_invalidations=ignore_invalidations,
	))


def _load_manifest(path: str) -> list[dict]:
	"""JSONL manifest records from a local path or `s3://` URL (ctbk R2 bucket)."""
	if path.startswith('s3://'):
		bkt, _, key = path[len('s3://'):].partition('/')
		client, bucket = _r2_client()
		if bkt != bucket:
			raise click.ClickException(f'bucket {bkt!r} != configured {bucket!r}')
		body = client.get_object(Bucket=bucket, Key=key)['Body'].read()  # type: ignore[attr-defined]
		lines = body.decode().splitlines()
	else:
		lines = Path(path).read_text().splitlines()
	return [json.loads(l) for l in lines if l.strip()]


@gbfs_engine.command('register', help='Sync a build manifest into the D1 `pyramid_shards` registry: one row per slot, the manifest\'s last record winning (a content-hashed rewrite appends the slot\'s new key), INSERT OR REPLACE via the worker registry proxy when `CTBK_REGISTRY_URL` is set (else D1 REST). Idempotent.')
@option('-b', '--batch-size', type=int, default=40, show_default=True, help='Rows per proxy call / D1 statement.')
@option('-n', '--dry-run', is_flag=True, help='Print row count + a sample; no D1 writes.')
@option('-P', '--pyramid', 'pyramid_name', default=None, help='Registry pyramid name [default: each record\'s own `pyramid` field].')
@argument('manifest', metavar='MANIFEST')
def gbfs_engine_register(
	batch_size: int,
	dry_run: bool,
	pyramid_name: str | None,
	manifest: str,
) -> None:
	from ctbk.pyramid_cascade.d1_http import register_rows
	# One row per registry slot (the D1 PK), the manifest's LAST record
	# winning: a content-hashed rewrite (canonicalize, rebuild) appends a new
	# record for the same slot, and that's the one the registry must point at.
	by_slot: dict[tuple, dict] = {}
	for r in _load_manifest(manifest):
		r = {**r, 'pyramid': pyramid_name or r['pyramid']}
		by_slot[(r['pyramid'], r['tier'], r['shard_dur'], r['period_start'])] = r
	recs = list(by_slot.values())
	if dry_run:
		names = Counter(r['pyramid'] for r in recs)
		print(f'{len(recs)} slots → pyramid_shards as {dict(names)}')
		return
	register_rows(recs, batch_size=batch_size)


@gbfs_engine.command('manifest', help='Summarize a build manifest (local path or `s3://` URL): shard counts per (tier, rung), period span; optionally diff key sets vs another manifest.')
@option('-d', '--diff', 'other', default=None, help='Second manifest; report key-set differences.')
@option('-H', '--head', 'head_n', type=int, default=0, help='Print the first N raw records (JSONL) instead of the summary.')
@argument('path', metavar='PATH')
def gbfs_engine_manifest(other: str | None, head_n: int, path: str) -> None:
	load = _load_manifest
	recs = load(path)
	if head_n:
		for r in recs[:head_n]:
			print(json.dumps(r, separators=(',', ':')))
		return
	by_rung = Counter((r['tier'], r['shard_dur']) for r in recs)
	starts = [r['period_start'] for r in recs]
	ends = [r['period_end'] for r in recs]
	fmt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M')
	print(f'{len(recs)} shards, periods {fmt(min(starts))} → {fmt(max(ends))}')
	for (tier, dur), n in sorted(by_rung.items()):
		print(f'  {tier:>4}@{dur:<5} {n}')
	if other:
		a = {r['key'] for r in recs}
		b = {r['key'] for r in load(other)}
		for label, only in [(f'only in {path}', a - b), (f'only in {other}', b - a)]:
			print(f'{label}: {len(only)}')
			for k in sorted(only):
				print(f'  {k}')
		if a != b:
			sys.exit(1)


@gbfs_engine.command('frame-cost', help='Frame-cost probe of one shard, footer-only (`specs/timelapse-map.md` §Frame cost): rows/RGs/footer bytes/`pyrmts.sort`, then per sampled bin the RGs whose `dt` stats cover it, the bytes a reader fetches for them under the projection (and all columns), the byte range, and whether it is adjacent to the previous bin\'s. With -k, the cost of a K-bin run from the first sampled bin as one read. URL = `https://…` or a bucket key (served via `--base`).')
@option('-b', '--bins', default=None, help='Explicit bins: comma-separated UTC ISO datetimes (default: -n evenly spaced over the shard).')
@option('-B', '--base', default='https://data.ctbk.dev/', show_default=True, help='Prefix for a bare key.')
@option('-c', '--columns', default='cell,dt,count_sum', show_default=True, help='Projection (comma-separated).')
@option('-k', '--chunk', type=int, default=0, help='Also cost a K-bin run from the first sampled bin.')
@option('-n', '--num-bins', type=int, default=5, show_default=True, help='Bins to sample.')
@option('-t', '--tier', default=None, help='Bin duration (default: the `{tier}` path component of the key, e.g. `1h` from `…/1h/32d/…`).')
@argument('url', metavar='URL')
def gbfs_engine_frame_cost(bins: str | None, base: str, columns: str, chunk: int, num_bins: int, tier: str | None, url: str) -> None:
	import fsspec
	import pyarrow.parquet as pq
	from ctbk.pyramid_cascade import frame_cost as fc
	from ctbk.pyramid_cascade.lite import dur_min
	if not re.match(r'^https?://', url):
		url = base + url
	tier = tier or url.rsplit('/', 3)[1]
	dur_ms = dur_min(tier) * 60_000
	with fsspec.filesystem('http').open(url, block_size=1 << 20) as f:
		md = pq.ParquetFile(f).metadata
	info = fc.shard_info(md)
	cols = columns.split(',')
	proj = fc.rg_spans(md, cols)
	full = fc.rg_spans(md)
	print(f'{url}')
	print(f'rows={info.rows:,} rgs={info.row_groups} footer={info.footer_bytes:,}B rg_size={info.rg_size} sort={info.sort} cols={",".join(info.columns)} bin={tier}')
	fmt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M')
	if bins:
		sel = [int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp() * 1000) for s in bins.split(',')]
	else:
		sel = fc.sample_bins(proj, dur_ms, num_bins)
	print(f'{"bin":<16} {"rgs":<10} {"rows":>6} {"proj_B":>8} {"all_B":>8} {"range":>21} adj')
	prev = None
	for b in sel:
		c = fc.bin_cost(proj, full, b, dur_ms)
		adj = '' if prev is None else ('y' if fc.adjacent(prev, c) else 'n')
		rgs = ','.join(map(str, c.rgs))
		print(f'{fmt(c.bin):<16} {rgs:<10} {c.rows:>6} {c.bytes:>8} {c.all_bytes:>8} {c.lo:>10}-{c.hi:<10} {adj}')
		prev = c
	if chunk:
		c = fc.run_cost(proj, full, sel[0], chunk, dur_ms)
		print(f'run {chunk}×{tier} from {fmt(c.bin)}: rgs={len(c.rgs)} rows={c.rows:,} proj_B={c.bytes:,} all_B={c.all_bytes:,} range={c.lo}-{c.hi} ({c.hi - c.lo:,}B contiguous)')


@gbfs_engine.command('gaps', help='The expected shards a real-prefix `engine submit -R -f` would build: the plan\'s cover minus what is built — the prefix\'s manifest (content-hashed keyTemplate: its rows are the only truth, legacy-keyed rows included) ∪ an R2 LIST (hashless). Slot keys to stdout, a per-rung count to stderr; exit 1 if any.')
@option('-C', '--config', 'config_name', required=True, help='Pyramid config basename under configs/pyramids/ (e.g. rides-start).')
@option('-m', '--manifest', 'manifest_name', default='manifest.jsonl', show_default=True, help='Manifest object name under the prefix.')
@option('-r', '--range', 'range_', default=None, help='Half-open `[FROM]/TO` (UTC ISO) [default: genesis → now].')
def gbfs_engine_gaps(config_name: str, manifest_name: str, range_: str | None) -> None:
	from pyrmts import parse_pyramid_yaml, pyramid_from_config
	from pyrmts.keys import template_has_hash
	from pyrmts_engine import compile_plan
	from pyrmts_engine.discovery import list_existing_keys, registry_key_set
	from pyrmts_engine.shard_index import StorageJsonlShardIndex
	from ctbk.pyramid_cascade.engine_check import config_prefix, merged_yaml
	from ctbk.pyramid_cascade.storage import storage_from_cfg
	_use_r2_rw_env()
	config_yaml = merged_yaml(config_name)
	cfg = parse_pyramid_yaml(config_yaml)
	storage = storage_from_cfg(cfg.storage)
	pyramid = pyramid_from_config(cfg, storage)
	from_, to = _engine_range(None, range_ or f'/{datetime.now(timezone.utc):%Y-%m-%dT%H:%M}', config_name)
	plan = compile_plan(pyramid, (from_, to))
	index = StorageJsonlShardIndex(storage, f'{config_prefix(config_yaml)}/{manifest_name}')
	if template_has_hash(pyramid.keyTemplate):
		done = registry_key_set(pyramid, index.current_records(config_name))
	else:
		done = list_existing_keys(pyramid) | index.existing_keys(config_name)
	missing = [e for e in plan.outputs if e.key not in done]
	by_rung = Counter((e.tier, e.shard_dur) for e in missing)
	err(f'{config_name}: {len(missing)}/{len(plan.outputs)} expected shards missing')
	for (tier, dur), n in sorted(by_rung.items()):
		err(f'  {tier:>4}@{dur:<5} {n}')
	for e in missing:
		print(e.key)
	if missing:
		sys.exit(1)


def _period_from_key(prefix: str, key: str) -> tuple[str, str, datetime, datetime]:
	"""`(tier, shard_dur, period_start, period_end)` for a `{prefix}/{tier}/{shard}/{label}.parquet` key.
	Labels are the engine's period labels (`2026-09-07`, `2026-09-07T03-10`, …)."""
	from pyrmts import shard_periods_covering
	rel = key[len(prefix) + 1:]
	if not rel.endswith('.parquet'):
		raise click.ClickException(f'not a shard key: {key}')
	tier, shard, label = rel[:-len('.parquet')].split('/')
	iso = re.sub(r'T(\d\d)-(\d\d)', r'T\1:\2', label)
	start = datetime.fromisoformat(iso).replace(tzinfo=timezone.utc)
	p = shard_periods_covering(start, start + timedelta(milliseconds=1), shard)[0]
	if p.start != start:
		raise click.ClickException(f'{key}: label {label!r} is not {shard}-aligned (period starts {p.start.isoformat()})')
	return tier, shard, p.start, p.end


@gbfs_engine.command('sweep', help='Delete shards whose period extends past CUTOFF (UTC ISO) from all three stores — R2, the D1 `pyramid_shards` registry, and the prefix\'s manifest. Run after an UNCAPPED `engine submit -f` on an engine without open-period classification (base image < pyrmts 72f2552): the fill\'s expected cover reaches `now`, so shards spanning source days that don\'t exist yet build with 0 rows for those days (or partial rows, for a shard straddling the last real day) and read as "built" to every later fill. Then re-fill CAPPED: `engine submit -f -r /CUTOFF`. Candidates = manifest records ∪ R2 listing (keys missing from the manifest are reported).')
@option('-C', '--config', 'config_name', default='smg-v1', show_default=True, help='Pyramid config basename (registry name and prefix default to it).')
@option('-k', '--key', 'keys_only', multiple=True, help='Sweep exactly these R2 keys instead of a CUTOFF (repeatable) — for a few known-bad shards inside a live tip, where a cutoff would also take legitimate neighbours.')
@option('-m', '--manifest', 'manifest_name', default='manifest.jsonl', show_default=True, help='Manifest object name under the prefix.')
@option('-n', '--dry-run', is_flag=True, help='List affected shards; no deletes.')
@option('-p', '--prefix', default=None, help='R2 key prefix [default: <config>].')
@option('-P', '--pyramid', 'pyramid_name', default=None, help='Registry pyramid name [default: <config>].')
@argument('cutoff', metavar='CUTOFF', required=False)
def gbfs_engine_sweep(
	config_name: str,
	keys_only: tuple[str, ...],
	manifest_name: str,
	dry_run: bool,
	prefix: str | None,
	pyramid_name: str | None,
	cutoff: str | None,
) -> None:
	from ctbk.pyramid_cascade.d1_http import d1_query
	prefix = prefix or config_name
	pyramid_name = pyramid_name or config_name
	if (cutoff is None) == (not keys_only):
		raise click.UsageError('pass exactly one of CUTOFF or -k/--key')
	if cutoff is not None:
		cut = datetime.fromisoformat(cutoff)
		cut = cut.replace(tzinfo=timezone.utc) if cut.tzinfo is None else cut.astimezone(timezone.utc)
		cut_ms = int(cut.timestamp()) * 1000
		cut_desc = f'extend past {cut.isoformat()}'
	else:
		cut_ms = None
		cut_desc = f'match {len(keys_only)} explicit key(s)'
	client, bucket = _r2_client()
	mkey = f'{prefix}/{manifest_name}'
	recs = _load_manifest(f's3://{bucket}/{mkey}')
	by_key = {r['key']: r for r in recs}
	paginator = client.get_paginator('list_objects_v2')
	r2_keys = [
		o['Key']
		for page in paginator.paginate(Bucket=bucket, Prefix=f'{prefix}/')
		for o in page.get('Contents') or []
		if o['Key'].endswith('.parquet')
	]
	unlisted = sorted(set(r2_keys) - set(by_key))
	if unlisted:
		err(f'sweep: {len(unlisted)} R2 shard(s) not in {mkey}: ' + ', '.join(unlisted[:5]) + (', …' if len(unlisted) > 5 else ''))
	victims: list[tuple[str, str, str, int, int]] = []  # (key, tier, shard_dur, period_start_ms, period_end_ms)
	for key in sorted(set(r2_keys) | set(by_key)):
		r = by_key.get(key)
		if r is not None:
			tier, shard, p0, p1 = r['tier'], r['shard_dur'], r['period_start'], r['period_end']
		else:
			tier, shard, s, e = _period_from_key(prefix, key)
			p0, p1 = int(s.timestamp()) * 1000, int(e.timestamp()) * 1000
		if (p1 > cut_ms) if cut_ms is not None else (key in keys_only):
			victims.append((key, tier, shard, p0, p1))
	if not victims:
		err(f'sweep: no shards under {prefix}/ {cut_desc}')
		return
	err(f'sweep: {len(victims)} shard(s) under {prefix}/ {cut_desc}:')
	fmt = lambda ms: datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M')
	for key, _t, _s, p0, p1 in victims:
		err(f'  {key}  [{fmt(p0)}, {fmt(p1)})')
	if dry_run:
		return
	keys = [v[0] for v in victims]
	for i in range(0, len(keys), 1000):
		client.delete_objects(Bucket=bucket, Delete={'Objects': [{'Key': k} for k in keys[i:i + 1000]], 'Quiet': True})  # type: ignore[attr-defined]
	err(f'  deleted {len(keys)} R2 object(s)')
	for i in range(0, len(keys), 50):
		chunk = keys[i:i + 50]
		d1_query(f"DELETE FROM pyramid_shards WHERE pyramid = ? AND key IN ({', '.join('?' * len(chunk))})", [pyramid_name, *chunk])
	err(f'  dropped {len(keys)} registry row(s) (pyramid={pyramid_name}, where present)')
	dropped = set(keys)
	keep = [r for r in recs if r['key'] not in dropped]
	if len(keep) != len(recs):
		out = '\n'.join(json.dumps(r, separators=(',', ':')) for r in keep) + '\n'
		client.put_object(Bucket=bucket, Key=mkey, Body=out.encode(), ContentType='application/jsonl')  # type: ignore[attr-defined]
		err(f'  {mkey}: {len(recs)} → {len(keep)} records')


@gbfs_engine.command('adopt', help='Adopt R2 shards that a build flushed but never recorded (the job died after the PUT — OOM, Spot reclaim): append them to the prefix\'s manifest (HEAD for bytes, streamed md5) and register them in D1. Default KEYS = every `.parquet` under the prefix missing from the manifest (what `sweep` reports as "not in manifest").')
@option('-C', '--config', 'config_name', default='smg-v1', show_default=True, help='Pyramid config basename (registry name and prefix default to it).')
@option('-m', '--manifest', 'manifest_name', default='manifest.jsonl', show_default=True, help='Manifest object name under the prefix.')
@option('-n', '--dry-run', is_flag=True, help='List the shards that would be adopted; no writes.')
@option('-p', '--prefix', default=None, help='R2 key prefix [default: <config>].')
@option('-P', '--pyramid', 'pyramid_name', default=None, help='Registry pyramid name [default: <config>].')
@argument('keys', metavar='KEYS', nargs=-1)
def gbfs_engine_adopt(
	config_name: str,
	manifest_name: str,
	dry_run: bool,
	prefix: str | None,
	pyramid_name: str | None,
	keys: tuple[str, ...],
) -> None:
	from hashlib import md5
	from ctbk.pyramid_cascade.d1_http import d1_query
	prefix = prefix or config_name
	pyramid_name = pyramid_name or config_name
	client, bucket = _r2_client()
	mkey = f'{prefix}/{manifest_name}'
	recs = _load_manifest(f's3://{bucket}/{mkey}')
	listed = {r['key'] for r in recs}
	if not keys:
		paginator = client.get_paginator('list_objects_v2')
		keys = tuple(sorted(
			o['Key']
			for page in paginator.paginate(Bucket=bucket, Prefix=f'{prefix}/')
			for o in page.get('Contents') or []
			if o['Key'].endswith('.parquet') and o['Key'] not in listed
		))
	else:
		dup = [k for k in keys if k in listed]
		if dup:
			raise click.ClickException(f'already in {mkey}: {dup}')
	if not keys:
		err(f'adopt: every shard under {prefix}/ is already in {mkey}')
		return
	err(f'adopt: {len(keys)} shard(s) → {mkey} + pyramid_shards({pyramid_name}):')
	for k in keys:
		err(f'  {k}')
	if dry_run:
		return
	new: list[dict] = []
	for k in keys:
		tier, shard, s, e = _period_from_key(prefix, k)
		obj = client.get_object(Bucket=bucket, Key=k)  # type: ignore[attr-defined]
		h = md5()
		n = 0
		for chunk in obj['Body'].iter_chunks(8 << 20):
			h.update(chunk)
			n += len(chunk)
		new.append({
			'pyramid': pyramid_name, 'tier': tier, 'shard_dur': shard,
			'period_start': int(s.timestamp()) * 1000, 'period_end': int(e.timestamp()) * 1000,
			'key': k, 'written_at': int(obj['LastModified'].timestamp() * 1000),
			'md5': h.hexdigest(), 'bytes': n,
		})
		err(f'  {k}: {n:,} B md5={h.hexdigest()}')
	out = '\n'.join(json.dumps(r, separators=(',', ':')) for r in recs + new) + '\n'
	client.put_object(Bucket=bucket, Key=mkey, Body=out.encode(), ContentType='application/jsonl')  # type: ignore[attr-defined]
	err(f'  {mkey}: {len(recs)} → {len(recs) + len(new)} records')
	cols = '(pyramid, tier, shard_dur, period_start, period_end, key, written_at)'
	params: list = []
	for r in new:
		params += [r['pyramid'], r['tier'], r['shard_dur'], r['period_start'], r['period_end'], r['key'], r['written_at']]
	d1_query(f"INSERT OR REPLACE INTO pyramid_shards {cols} VALUES {', '.join(['(?, ?, ?, ?, ?, ?, ?)'] * len(new))}", params)
	err(f'  registered {len(new)}')


@gbfs_r2.command('pq', help='Inspect a parquet object on R2: schema + row count; optionally head rows and row-group metadata (range reads, no full download).')
@option('-m', '--metadata', 'show_meta', is_flag=True, help='Row-group count/sizes and file metadata.')
@option('-n', '--head', 'head_n', type=int, default=0, help='Print the first N rows.')
@argument('key', metavar='KEY')
def gbfs_r2_pq(show_meta: bool, head_n: int, key: str) -> None:
	import pyarrow.parquet as pq
	import s3fs
	acct, akid, sk = _r2_creds()
	bucket = os.environ.get('R2_BUCKET', 'ctbk')
	fs = s3fs.S3FileSystem(
		key=akid,
		secret=sk,
		endpoint_url=f'https://{acct}.r2.cloudflarestorage.com',
	)
	with fs.open(f'{bucket}/{key}') as f:
		pf = pq.ParquetFile(f)
		md = pf.metadata
		print(f'{key}: {md.num_rows:,} rows, {md.num_row_groups} row groups')
		print(pf.schema_arrow)
		if show_meta:
			for i in range(md.num_row_groups):
				rg = md.row_group(i)
				print(f'  rg {i}: {rg.num_rows:,} rows, {rg.total_byte_size:,} B')
		if head_n:
			batch = next(pf.iter_batches(batch_size=head_n))
			print(batch.to_pandas().to_string())


# ─── feed subgroup ──────────────────────────────────────────────────────
#
# Upstream-feed characterization: how often does `last_updated` (LU)
# advance, how stale is the content we receive (CDN cache behavior), and
# is same-LU content byte-identical? Feeds the LU-attribution migration
# (`specs/lu-attribution.md`): using LU as time-of-record instead of the
# poller's wall clock.

# What the poller (`gbfs/worker`) fetches:
FEED_STATUS_URL = 'https://gbfs.lyft.com/gbfs/1.1/bkn/en/station_status.json'
FEED_STATUS_URL_23 = 'https://gbfs.lyft.com/gbfs/2.3/bkn/en/station_status.json'

# Response headers worth recording per sample (CDN provenance / cache age).
_FEED_HDRS = [
	'age', 'cache-control', 'cf-cache-status', 'date', 'etag',
	'last-modified', 'via', 'x-amz-cf-id', 'x-amz-cf-pop', 'x-cache',
]


@gbfs.group('feed', help='Upstream GBFS feed probes: `last_updated` cadence, cache behavior, content identity.')
def gbfs_feed() -> None:
	pass


@gbfs_feed.command('probe', help='Sample the feed every INTERVAL seconds for DURATION seconds; one JSON line per sample on stdout.')
@option('-d', '--duration', type=float, default=900., show_default=True, help='Total probe wall-clock seconds.')
@option('-i', '--interval', type=float, default=5., show_default=True, help='Seconds between samples (fixed grid from start).')
@option('-n', '--no-cache', 'no_cache', is_flag=True, help='Send `Cache-Control: no-cache` (compare vs default CDN behavior).')
@option('-u', '--url', default=FEED_STATUS_URL, show_default=True, help='Feed URL (see also the 2.3 variant).')
def gbfs_feed_probe(
	duration: float,
	interval: float,
	no_cache: bool,
	url: str,
) -> None:
	import hashlib
	import time as _time

	t0 = _time.time()
	k = 0
	n_err = 0
	while True:
		target = t0 + k * interval
		now = _time.time()
		if target - t0 > duration:
			break
		if target > now:
			_time.sleep(target - now)
		k += 1
		req = _urlrequest.Request(url)
		if no_cache:
			req.add_header('Cache-Control', 'no-cache')
		t_req = _time.time()
		try:
			with _urlrequest.urlopen(req, timeout=20) as resp:
				body = resp.read()
				hdrs = {h: resp.headers.get(h) for h in _FEED_HDRS if resp.headers.get(h) is not None}
		except (HTTPError, URLError, OSError) as e:
			n_err += 1
			err(f'sample {k}: fetch failed: {e}')
			continue
		t_resp = _time.time()
		d = json.loads(body)
		stations = d.get('data', {}).get('stations', [])
		canon = json.dumps(
			sorted(stations, key=lambda s: s.get('station_id', '')),
			sort_keys=True, separators=(',', ':'),
		).encode()
		print(json.dumps({
			't': round(t_req, 3),
			'rt_ms': round((t_resp - t_req) * 1000),
			'lu': d.get('last_updated'),
			'ttl': d.get('ttl'),
			'n': len(stations),
			'body_md5': hashlib.md5(body).hexdigest(),
			'stations_md5': hashlib.md5(canon).hexdigest(),
			'hdrs': hdrs,
		}), flush=True)
	err(f'{k} samples attempted, {n_err} failed')


@gbfs_feed.command('stats', help='Analyze `feed probe` JSONL: LU cadence, detection latency, same-LU content identity, cache headers.')
@argument('paths', nargs=-1, required=True)
def gbfs_feed_stats(paths: tuple[str, ...]) -> None:
	from statistics import mean, median

	for path in paths:
		with (sys.stdin if path == '-' else open(path)) as f:
			samples = [json.loads(line) for line in f if line.strip()]
		if not samples:
			err(f'{path}: no samples')
			continue
		samples.sort(key=lambda s: s['t'])
		span = samples[-1]['t'] - samples[0]['t']
		print(f'── {path}: {len(samples)} samples over {span / 60:.1f} min')

		# LU timeline: first/last sighting per distinct LU, in time order.
		lus: list[dict] = []
		for s in samples:
			if not lus or lus[-1]['lu'] != s['lu']:
				lus.append({'lu': s['lu'], 't_first': s['t'], 't_last': s['t'], 'md5s': set(), 'body_md5s': set()})
			lus[-1]['t_last'] = s['t']
			lus[-1]['md5s'].add(s['stations_md5'])
			lus[-1]['body_md5s'].add(s['body_md5'])

		deltas = [b['lu'] - a['lu'] for a, b in zip(lus, lus[1:])]
		if deltas:
			regress = sum(1 for d in deltas if d < 0)
			print(f'  distinct LUs: {len(lus)}; cadence (s): min={min(deltas)} p50={median(deltas)} mean={mean(deltas):.1f} max={max(deltas)}'
				+ (f'; {regress} REGRESSIONS (LU went backwards)' if regress else ''))
		lat = [u['t_first'] - u['lu'] for u in lus[1:]]  # skip first (LU predates probe start)
		if lat:
			lat_s = sorted(lat)
			print(f'  detection latency (first-seen − LU, s): min={lat_s[0]:.1f} p50={lat_s[len(lat_s) // 2]:.1f} p95={lat_s[int(len(lat_s) * .95)]:.1f} max={lat_s[-1]:.1f}')

		multi = [u for u in lus if len(u['md5s']) > 1]
		multi_body = [u for u in lus if len(u['body_md5s']) > 1]
		print(f'  same-LU content: {len(multi)} of {len(lus)} LUs had >1 distinct stations_md5'
			+ f' ({len(multi_body)} >1 body_md5)')
		for u in multi[:5]:
			print(f'    LU {u["lu"]} ({datetime.fromtimestamp(u["lu"], tz=timezone.utc):%H:%M:%S}Z): {len(u["md5s"])} station-payload variants')

		hdr_counts: Counter = Counter()
		ages: list[float] = []
		for s in samples:
			h = s.get('hdrs', {})
			for key in ('x-cache', 'cf-cache-status'):
				if key in h:
					hdr_counts[f'{key}: {h[key]}'] += 1
			if 'age' in h:
				ages.append(float(h['age']))
		for hv, n in hdr_counts.most_common():
			print(f'  {hv}: {n}')
		if ages:
			ages.sort()
			print(f'  Age header (s): min={ages[0]:.0f} p50={ages[len(ages) // 2]:.0f} max={ages[-1]:.0f}')


@gbfs_engine.command('tl-check', help='Check candidate minute/quarter-hour sums against its hourly tier and a baseline hourly pyramid, using exact manifest covers. Read-only; cache immutable shards locally.')
@option('-a', '--anchor', 'anchors', multiple=True, default=('start', 'end'), type=click.Choice(['start', 'end']))
@option('-b', '--baseline', default='rides-tl', show_default=True)
@option('-c', '--candidate', required=True)
@option('-m', '--monthly', is_flag=True, help='Stream one calendar month at a time to bound full-history memory.')
@option('-o', '--out', type=click.Path(path_type=Path), default=None)
@option('-r', '--range', 'range_', required=True, help='Half-open FROM/TO UTC ISO range.')
def gbfs_engine_tl_check(
	anchors: tuple[str, ...],
	baseline: str,
	candidate: str,
	monthly: bool,
	out: Path | None,
	range_: str,
) -> None:
	from ctbk.pyramid_cascade.timelapse_check import compare_anchor, epoch_ms, month_ranges
	from pathlib import PurePosixPath
	start, end = (epoch_ms(s + 'T00:00:00Z' if len(s) == 10 else s) for s in range_.split('/'))
	if end <= start:
		raise click.UsageError('range end must follow start')
	r2, bucket = _r2_client()
	cache = Path('tmp/tl-check')
	def get(key: str) -> bytes:
		if '..' in PurePosixPath(key).parts or key.startswith('/'):
			raise ValueError(f'invalid manifest key {key!r}')
		immutable = re.search(r'\.[0-9a-f]{12}\.parquet$', key) is not None
		path = cache / key
		if immutable and path.exists():
			return path.read_bytes()
		data = r2.get_object(Bucket=bucket, Key=key)['Body'].read()
		if immutable:
			path.parent.mkdir(parents=True, exist_ok=True)
			path.write_bytes(data)
		return data
	report = []
	for lo, hi in month_ranges(start, end) if monthly else [(start, end)]:
		for anchor in anchors:
			checked = compare_anchor(candidate.rstrip('/'), baseline.rstrip('/'), anchor, lo, hi, get)
			checked['range'] = [lo, hi]
			report.append(checked)
			err(f'{anchor} {datetime.fromtimestamp(lo / 1000, timezone.utc):%Y-%m}: exact parity passed')
	text = json.dumps(report, indent=2) + '\n'
	if out:
		out.parent.mkdir(parents=True, exist_ok=True)
		out.write_text(text)
	print(text, end='')


@gbfs_engine.command('tl-finalize', help='Verify full hourly (and optionally minute) manifest coverage through YM, then publish conservative start/end cache watermarks. Run only after both source-capped builds succeed.')
@option('-f/-F', '--fine/--no-fine', default=True, help='Verify the minute-first serving prefix (default); -F selects legacy hourly.')
@option('-n', '--dry-run', is_flag=True, help='Check coverage and print watermarks; no writes.')
@argument('ym', metavar='YM')
def gbfs_engine_tl_finalize(fine: bool, dry_run: bool, ym: str) -> None:
	from ctbk.pyramid_cascade.timelapse_check import tier_cover
	from ctbk.pyramid_cascade.timelapse_cadence import finality
	from ctbk.pyramid_cascade.lite import RIDES_GENESIS
	ym, m0 = _ym_month(ym)
	m1 = datetime(m0.year + 1, 1, 1, tzinfo=timezone.utc) if m0.month == 12 else m0.replace(month=m0.month + 1)
	r2, bucket = _r2_client(rw=not dry_run)
	specs = RIDES_TL_FINE_ANCHOR_SPECS if fine else RIDES_TL_ANCHOR_SPECS
	for _, prefix, _ in specs:
		manifest = r2.get_object(Bucket=bucket, Key=f'{prefix}/manifest.jsonl')['Body'].read().decode()
		for tier in ['1h', '1m'] if fine else ['1h']:
			tier_cover(manifest, tier, int(RIDES_GENESIS.timestamp() * 1000), int(m1.timestamp() * 1000))
	watermarks = finality(m0, m1)
	for _, prefix, _ in specs:
		anchor = prefix.rsplit('/', 1)[1]
		key = f'{prefix}/final.json'
		value = watermarks[anchor]
		if not dry_run:
			r2.put_object(Bucket=bucket, Key=key, Body=(json.dumps({'finalThrough': value}) + '\n').encode(), ContentType='application/json')
		err(f'{key}: finalThrough={value}' + (' (dry-run)' if dry_run else ''))
