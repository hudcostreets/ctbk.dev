import re

from click.testing import CliRunner
import pytest

from ctbk import gbfs_cli

TABLES = ('pyramid_shards', 'pyramid_rg_files', 'pyramid_row_groups', 'pyramid_rg_fences')
KEYS = ['old/1m/1d/a.parquet', 'old/1m/1d/b.parquet', 'old/1m/1d/c.parquet']
# An open period's shard: indexed, not registered yet.
OPEN = 'old/1m/2d/d.parquet'
# Indexed, but its object is gone.
GONE = 'old/1m/2d/e.parquet'
# Rows each shard's move touches: `a` is indexed (1 file, 3 row groups, 1 fence), `b` and `c` aren't; `d` is indexed
# (1 file, 2 row groups, 1 fence) and has no registry row.
ROWS = {
	KEYS[0]: dict(zip(TABLES, (1, 1, 3, 1))),
	KEYS[1]: dict(zip(TABLES, (1, 0, 0, 0))),
	KEYS[2]: dict(zip(TABLES, (1, 0, 0, 0))),
	OPEN: dict(zip(TABLES, (0, 1, 2, 1))),
}


class Client:
	"""`_r2_client` stand-in: one LIST page per prefix, from `objects` (key → (etag, size))."""
	def __init__(self, objects: dict[str, tuple[str, int]]):
		self.objects = objects

	def get_paginator(self, name: str):
		assert name == 'list_objects_v2'
		client = self
		class Paginator:
			def paginate(self, Bucket: str, Prefix: str):
				assert Bucket == 'ctbk'
				return [{'Contents': [
					{'Key': k, 'ETag': f'"{etag}"', 'Size': size}
					for k, (etag, size) in sorted(client.objects.items()) if k.startswith(Prefix)
				]}]
		return Paginator()


def copied(*, skip: str | None = None, etag: dict[str, str] | None = None, keys: list[str] = KEYS) -> dict[str, tuple[str, int]]:
	objects = {}
	for i, k in enumerate(keys):
		objects[k] = (f'e{i}', 100 + i)
		to = k.replace('old/', 'new/', 1)
		if to != skip:
			objects[to] = ((etag or {}).get(to, f'e{i}'), 100 + i)
	return objects


def registry(posts: list[dict], indexed_only: tuple[str, ...]):
	"""`_registry_post` stand-in: `existing_keys` lists KEYS, `rgi_keys` the indexed `a` plus `indexed_only`; `rekey`
	answers per move from ROWS."""
	def post(env_name: str, body: dict) -> dict:
		assert env_name == 'prod'
		posts.append(body)
		if body['op'] == 'existing_keys':
			return {'keys': list(reversed(KEYS))}
		if body['op'] == 'rgi_keys':
			assert body['prefix'] == 'old/'
			return {'keys': sorted([KEYS[0], *indexed_only])}
		assert body['op'] == 'rekey'
		per = [ROWS[m['from']] for m in body['moves']]
		rows = {t: sum(p[t] for p in per) for t in TABLES}
		return {
			'rows': rows, 'perMove': per, 'unregistered': [m['from'] for m, p in zip(body['moves'], per) if not p['pyramid_shards']],
			'rowsWritten': 0 if body['dry_run'] else sum(rows.values()), 'rowsRead': 0,
		}
	return post


ALL = [*KEYS, OPEN]


def move(i: int) -> dict:
	return {'from': ALL[i], 'to': ALL[i].replace('old/', 'new/', 1), 'etag': f'e{i}'}


def rekey(moves: list[int], dry_run: bool) -> dict:
	return {'op': 'rekey', 'from_pyramid': 'old', 'to_pyramid': 'new', 'moves': [move(i) for i in moves], 'dry_run': dry_run}


LISTS = [{'op': 'existing_keys', 'pyramid': 'old'}, {'op': 'rgi_keys', 'prefix': 'old/'}]


def run(
	monkeypatch: pytest.MonkeyPatch,
	objects: dict,
	args: list[str],
	indexed_only: tuple[str, ...] = (),
) -> tuple[object, list[dict], list[str]]:
	posts: list[dict] = []
	progress: list[str] = []
	monkeypatch.setattr(gbfs_cli, '_registry_post', registry(posts, indexed_only))
	monkeypatch.setattr(gbfs_cli, '_r2_client', lambda rw=False: (Client(objects), 'ctbk'))
	monkeypatch.setattr(gbfs_cli, 'err', progress.append)
	result = CliRunner().invoke(gbfs_cli.gbfs_d1_rename, [*args, 'old', 'new'])
	return result, posts, [re.sub(r', \d+s\)$', ', <t>s)', line) for line in progress]


PLAN = 'old → new: 3 of 3 registered shards, 0 of 0 indexed but unregistered; rows: pyramid_shards 3, pyramid_rg_files 1, pyramid_row_groups 3, pyramid_rg_fences 1'


def test_dry_run_counts_rows(monkeypatch: pytest.MonkeyPatch) -> None:
	result, posts, progress = run(monkeypatch, copied(), [])
	assert result.exit_code == 0, result.output
	assert posts == [*LISTS, rekey([0, 1, 2], True)]
	assert progress == [PLAN, '(dry run: 8 rows would move; pass -y to move them)']


def test_moves_in_batches_of_whole_shards(monkeypatch: pytest.MonkeyPatch) -> None:
	# `a` alone (6 rows) exceeds the 5-row budget: its batch still takes it whole, and `b` starts the next.
	result, posts, progress = run(monkeypatch, copied(), ['-y', '-b', '5'])
	assert result.exit_code == 0, result.output
	assert posts == [
		*LISTS,
		rekey([0, 1, 2], True),
		rekey([0], False),
		rekey([1, 2], False),
	]
	assert progress == [
		PLAN,
		'batch 1/2: 1 shards, 6 rows moved, D1 rows_written 6 (total 6, <t>s)',
		'batch 2/2: 2 shards, 2 rows moved, D1 rows_written 2 (total 8, <t>s)',
		'moved 8 rows (pyramid_shards 3, pyramid_rg_files 1, pyramid_row_groups 3, pyramid_rg_fences 1); D1 rows_written 8 (1.00 per row)',
	]


def test_limit_moves_the_first_shards(monkeypatch: pytest.MonkeyPatch) -> None:
	result, posts, progress = run(monkeypatch, copied(), ['-y', '-n', '1'])
	assert result.exit_code == 0, result.output
	assert posts == [*LISTS, rekey([0], True), rekey([0], False)]
	assert progress[0] == 'old → new: 1 of 3 registered shards, 0 of 0 indexed but unregistered; rows: pyramid_shards 1, pyramid_rg_files 1, pyramid_row_groups 3, pyramid_rg_fences 1'


def test_refuses_missing_or_differing_copies(monkeypatch: pytest.MonkeyPatch) -> None:
	objects = copied(skip='new/1m/1d/b.parquet', etag={'new/1m/1d/c.parquet': 'zz'})
	result, posts, progress = run(monkeypatch, objects, ['-y'])
	assert result.exit_code == 1
	assert result.output == "Error: 2 of 3 shards can't move (copy them first: `ctbk gbfs r2 cp -r old new`)\n"
	assert posts == LISTS
	assert progress == [
		'  new/1m/1d/b.parquet: not copied',
		"  new/1m/1d/c.parquet: copy differs (etag, size) ('zz', 102) vs ('e2', 102)",
	]


def test_moves_indexed_unregistered_shards(monkeypatch: pytest.MonkeyPatch) -> None:
	# `d` (an open period's shard, indexed before reconcile registers it) moves with the rest, and its empty registry
	# move isn't reported as a shard gone missing; `e`'s object is gone, so it's skipped.
	result, posts, progress = run(monkeypatch, copied(keys=ALL), ['-y'], indexed_only=(OPEN, GONE))
	assert result.exit_code == 0, result.output
	assert posts == [*LISTS, rekey([0, 1, 2, 3], True), rekey([0, 1, 2, 3], False)]
	assert progress == [
		'  old/1m/2d/e.parquet: indexed but not on R2 (skipped; `ctbk gbfs rgi prune` drops its index rows)',
		'old → new: 3 of 3 registered shards, 1 of 2 indexed but unregistered; rows: pyramid_shards 3, pyramid_rg_files 2, pyramid_row_groups 5, pyramid_rg_fences 2',
		'batch 1/1: 4 shards, 12 rows moved, D1 rows_written 12 (total 12, <t>s)',
		'moved 12 rows (pyramid_shards 3, pyramid_rg_files 2, pyramid_row_groups 5, pyramid_rg_fences 2); D1 rows_written 12 (1.00 per row)',
	]


def test_refuses_uncopied_indexed_unregistered_shards(monkeypatch: pytest.MonkeyPatch) -> None:
	result, posts, progress = run(monkeypatch, copied(keys=ALL, skip='new/1m/2d/d.parquet'), ['-y'], indexed_only=(OPEN,))
	assert result.exit_code == 1
	assert result.output == "Error: 1 of 4 shards can't move (copy them first: `ctbk gbfs r2 cp -r old new`)\n"
	assert posts == LISTS
	assert progress == ['  new/1m/2d/d.parquet: not copied (indexed, unregistered)']
