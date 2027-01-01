import json

import pytest
from click.testing import CliRunner

from ctbk import gbfs_cli

KEYS = ['avail-v6/1m/1d/2026-12-30.parquet', 'avail-v6/1m/1d/2026-12-31.parquet', 'avail-v6/1m/3h/2026-12-31T21.parquet', 'gone.parquet']


def writes(row_groups: int, fences: int, files: int, schemas: int = 0) -> dict:
	return {'files': files, 'schemas': schemas, 'rowGroups': row_groups, 'fences': fences}


def registry(responses: dict[str, dict], posts: list[dict]):
	"""`_registry_post` stand-in: records each body, answers by key."""
	def post(env_name: str, body: dict) -> dict:
		posts.append(body)
		return {'key': body['key'], **responses[body['key']], 'ms': 5}
	return post


@pytest.mark.parametrize('flags, op, verb, responses', [
	(
		['-n'], 'rgi_diff', 'to write', {
			KEYS[0]: {'indexed': {'n_rgs': 2992, 'etag': 'a'}, 'writes': writes(0, 0, 0)},
			KEYS[1]: {'indexed': None, 'writes': writes(2992, 2992, 1, 1)},
			KEYS[2]: {'indexed': None, 'writes': None},
			KEYS[3]: {'gone': True},
		},
	),
	(
		[], 'rgi_fill', 'written', {
			KEYS[0]: {'indexed': {'n_rgs': 2992, 'etag': 'a'}, 'writes': writes(0, 0, 0)},
			KEYS[1]: {'indexed': {'n_rgs': 2992, 'etag': 'b'}, 'writes': writes(2992, 2992, 1, 1)},
			KEYS[2]: {'indexed': None, 'writes': None},
			KEYS[3]: {'gone': True},
		},
	),
])
def test_rgi_fill_reports_rows_written(
	monkeypatch: pytest.MonkeyPatch,
	flags: list[str],
	op: str,
	verb: str,
	responses: dict[str, dict],
) -> None:
	posts: list[dict] = []
	progress: list[str] = []
	monkeypatch.setattr(gbfs_cli, '_registry_post', registry(responses, posts))
	monkeypatch.setattr(gbfs_cli, 'err', progress.append)
	result = CliRunner().invoke(gbfs_cli.gbfs_rgi_fill, [*flags, *KEYS])
	assert result.exit_code == 0, result.output
	assert posts == [{'op': op, 'key': k} for k in KEYS]
	assert [json.loads(line) for line in result.stdout.splitlines()] == [{'key': k, **responses[k], 'ms': 5} for k in KEYS]
	indexed = '2992 rgs indexed' if op == 'rgi_fill' else 'not indexed'
	assert progress == [
		f'[1/4] {KEYS[0]}: 2992 rgs indexed; 0 rows (0 row groups, 0 fences, 0 files, 0 schemas) {verb} (5ms)',
		f'[2/4] {KEYS[1]}: {indexed}; 5,986 rows (2,992 row groups, 2,992 fences, 1 files, 1 schemas) {verb} (5ms)',
		f'[3/4] {KEYS[2]}: skipped (5ms)',
		f'[4/4] {KEYS[3]}: gone (5ms)',
		f"4 keys: 5,986 rows (2,992 row groups, 2,992 fences, 1 files, 1 schemas) {verb}; $0.01 at $1/M rows written (past the plan's 50M/month)",
	]
