import re

from click.testing import CliRunner
import pytest

from ctbk import gbfs_cli

TABLES = ('pyramid_shards', 'pyramid_rg_files', 'pyramid_row_groups', 'pyramid_rg_fences')
KEYS = ['old/1m/1d/a.parquet', 'old/1m/1d/b.parquet', 'old/1m/1d/c.parquet']
# Rows each shard's move touches: `a` is indexed (1 file, 3 row groups, 1 fence), `b` and `c` aren't.
ROWS = {
	KEYS[0]: dict(zip(TABLES, (1, 1, 3, 1))),
	KEYS[1]: dict(zip(TABLES, (1, 0, 0, 0))),
	KEYS[2]: dict(zip(TABLES, (1, 0, 0, 0))),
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


def copied(*, skip: str | None = None, etag: dict[str, str] | None = None) -> dict[str, tuple[str, int]]:
	objects = {}
	for i, k in enumerate(KEYS):
		objects[k] = (f'e{i}', 100 + i)
		to = k.replace('old/', 'new/', 1)
		if to != skip:
			objects[to] = ((etag or {}).get(to, f'e{i}'), 100 + i)
	return objects


def registry(posts: list[dict]):
	"""`_registry_post` stand-in: `existing_keys` lists KEYS; `rekey` answers per move from ROWS."""
	def post(env_name: str, body: dict) -> dict:
		assert env_name == 'prod'
		posts.append(body)
		if body['op'] == 'existing_keys':
			return {'keys': list(reversed(KEYS))}
		assert body['op'] == 'rekey'
		per = [ROWS[m['from']] for m in body['moves']]
		rows = {t: sum(p[t] for p in per) for t in TABLES}
		return {
			'rows': rows, 'perMove': per, 'unregistered': [],
			'rowsWritten': 0 if body['dry_run'] else sum(rows.values()), 'rowsRead': 0,
		}
	return post


def move(i: int) -> dict:
	return {'from': KEYS[i], 'to': KEYS[i].replace('old/', 'new/', 1), 'etag': f'e{i}'}


def rekey(moves: list[int], dry_run: bool) -> dict:
	return {'op': 'rekey', 'from_pyramid': 'old', 'to_pyramid': 'new', 'moves': [move(i) for i in moves], 'dry_run': dry_run}


def run(monkeypatch: pytest.MonkeyPatch, objects: dict, args: list[str]) -> tuple[object, list[dict], list[str]]:
	posts: list[dict] = []
	progress: list[str] = []
	monkeypatch.setattr(gbfs_cli, '_registry_post', registry(posts))
	monkeypatch.setattr(gbfs_cli, '_r2_client', lambda rw=False: (Client(objects), 'ctbk'))
	monkeypatch.setattr(gbfs_cli, 'err', progress.append)
	result = CliRunner().invoke(gbfs_cli.gbfs_d1_rename, [*args, 'old', 'new'])
	return result, posts, [re.sub(r', \d+s\)$', ', <t>s)', line) for line in progress]


PLAN = 'old → new: 3 of 3 registered shards; rows: pyramid_shards 3, pyramid_rg_files 1, pyramid_row_groups 3, pyramid_rg_fences 1'


def test_dry_run_counts_rows(monkeypatch: pytest.MonkeyPatch) -> None:
	result, posts, progress = run(monkeypatch, copied(), [])
	assert result.exit_code == 0, result.output
	assert posts == [{'op': 'existing_keys', 'pyramid': 'old'}, rekey([0, 1, 2], True)]
	assert progress == [PLAN, '(dry run: 8 rows would move; pass -y to move them)']


def test_moves_in_batches_of_whole_shards(monkeypatch: pytest.MonkeyPatch) -> None:
	# `a` alone (6 rows) exceeds the 5-row budget: its batch still takes it whole, and `b` starts the next.
	result, posts, progress = run(monkeypatch, copied(), ['-y', '-b', '5'])
	assert result.exit_code == 0, result.output
	assert posts == [
		{'op': 'existing_keys', 'pyramid': 'old'},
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
	assert posts == [{'op': 'existing_keys', 'pyramid': 'old'}, rekey([0], True), rekey([0], False)]
	assert progress[0] == 'old → new: 1 of 3 registered shards; rows: pyramid_shards 1, pyramid_rg_files 1, pyramid_row_groups 3, pyramid_rg_fences 1'


def test_refuses_missing_or_differing_copies(monkeypatch: pytest.MonkeyPatch) -> None:
	objects = copied(skip='new/1m/1d/b.parquet', etag={'new/1m/1d/c.parquet': 'zz'})
	result, posts, progress = run(monkeypatch, objects, ['-y'])
	assert result.exit_code == 1
	assert result.output == "Error: 2 of 3 registered shards can't move (copy them first: `ctbk gbfs r2 cp -r old new`)\n"
	assert posts == [{'op': 'existing_keys', 'pyramid': 'old'}]
	assert progress == [
		'  new/1m/1d/b.parquet: not copied',
		"  new/1m/1d/c.parquet: copy differs (etag, size) ('zz', 102) vs ('e2', 102)",
	]
