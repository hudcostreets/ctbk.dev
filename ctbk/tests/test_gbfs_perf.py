import click
import pytest
from click.testing import CliRunner

from ctbk import gbfs_perf


def test_perf_sql_for_misses_keeps_only_points_with_io_times() -> None:
	assert gbfs_perf.perf_sql('miss', 'prod', '6h', '/api/rides').split('\n') == [
		'SELECT blob1 AS route,',
		'  SUM(_sample_interval) AS n,',
		'  quantileWeighted(0.5)(double1, _sample_interval) AS wall_p50,',
		'  quantileWeighted(0.9)(double1, _sample_interval) AS wall_p90,',
		'  quantileWeighted(0.99)(double1, _sample_interval) AS wall_p99,',
		'  quantileWeighted(0.5)(double3, _sample_interval) AS d1_p50,',
		'  quantileWeighted(0.9)(double3, _sample_interval) AS d1_p90,',
		'  quantileWeighted(0.5)(double7, _sample_interval) AS r2_p50,',
		'  quantileWeighted(0.9)(double7, _sample_interval) AS r2_p90,',
		'  SUM(double4 * _sample_interval) / SUM(_sample_interval) AS d1_calls,',
		'  SUM(double6 * _sample_interval) / SUM(_sample_interval) AS d1_rows,',
		'  SUM(double5 * _sample_interval) / SUM(_sample_interval) AS d1_sql_ms,',
		'  SUM(double8 * _sample_interval) / SUM(_sample_interval) AS r2_calls,',
		'  SUM(double9 * _sample_interval) / SUM(_sample_interval) / 1000000 AS r2_mb',
		'FROM ctbk_perf',
		"WHERE timestamp > NOW() - INTERVAL '6' HOUR AND blob4 = 'miss' AND blob7 = 'prod' AND blob1 = '/api/rides' AND double4 + double8 > 0",
		'GROUP BY route ORDER BY n DESC FORMAT JSON',
	]


def test_perf_sql_for_hits_over_all_routes() -> None:
	where = [line for line in gbfs_perf.perf_sql('hit', 'dev', '30m', None).split('\n') if line.startswith('WHERE')]
	assert where == ["WHERE timestamp > NOW() - INTERVAL '30' MINUTE AND blob4 = 'hit' AND blob7 = 'dev'"]


def test_interval_refuses_other_units() -> None:
	with pytest.raises(click.BadParameter) as e:
		gbfs_perf.interval('1w')
	assert e.value.message == "expected <N>m, <N>h or <N>d, got '1w'"


def test_perf_prints_an_aligned_table(monkeypatch: pytest.MonkeyPatch) -> None:
	# As the API returns them: counts as strings, the rest as numbers.
	rows = [
		{'route': '/api/rides', 'n': '146', 'wall_p50': 407.2, 'wall_p90': 1210.5, 'wall_p99': 2067, 'd1_p50': 21.4, 'd1_p90': 48, 'r2_p50': 310.6, 'r2_p90': 990, 'd1_calls': 8.04, 'd1_rows': 3120.5, 'd1_sql_ms': 9.66, 'r2_calls': 14.5, 'r2_mb': 2.345},
		{'route': '/api/avail/cells', 'n': '9', 'wall_p50': 1312, 'wall_p90': 2480, 'wall_p99': 2480, 'd1_p50': 5, 'd1_p90': 7, 'r2_p50': 1101, 'r2_p90': 2204, 'd1_calls': 3, 'd1_rows': 40, 'd1_sql_ms': 1.2, 'r2_calls': 31, 'r2_mb': 18.1},
	]
	sqls: list[str] = []
	monkeypatch.setattr(gbfs_perf, 'query', lambda sql: sqls.append(sql) or rows)
	result = CliRunner().invoke(gbfs_perf.gbfs_perf, ['-s', '2d'])
	assert result.exit_code == 0, result.output
	assert [sqls[0].split('\n')[-2]] == [
		"WHERE timestamp > NOW() - INTERVAL '2' DAY AND blob4 = 'miss' AND blob7 = 'prod' AND double4 + double8 > 0",
	]
	assert result.stdout.split('\n') == [
		'route               n  wall p50    p90    p99  D1 wait p50  p90  R2 wait p50    p90  D1 calls  rows read  SQL ms  R2 calls  R2 MB',
		'/api/rides        146       407  1,210  2,067           21   48          311    990       8.0      3,120     9.7      14.5   2.35',
		'/api/avail/cells    9     1,312  2,480  2,480            5    7        1,101  2,204       3.0         40     1.2      31.0  18.10',
		'',
	]


def test_since_iso_takes_durations_or_iso_times() -> None:
	now = gbfs_perf.datetime(2027, 1, 1, 4, 0, 30, tzinfo=gbfs_perf.timezone.utc)
	assert [gbfs_perf.since_iso(s, now) for s in ['15m', '6h', '2d', '2026-12-31T00:00:00Z']] == [
		'2027-01-01T03:45:30Z', '2026-12-31T22:00:30Z', '2026-12-30T04:00:30Z', '2026-12-31T00:00:00Z',
	]


def test_d1_top_prints_one_line_per_statement(monkeypatch: pytest.MonkeyPatch) -> None:
	monkeypatch.setenv('CLOUDFLARE_ACCOUNT_ID', 'acct')
	calls: list[tuple[str, dict]] = []
	groups = [
		{'count': 73, 'sum': {'rowsRead': 219, 'rowsWritten': 0, 'queryDurationMs': 12.3}, 'dimensions': {'query': 'SELECT fp, schema\n  FROM "pyramid_rg_schemas" WHERE fp IN (SELECT value FROM json_each(?1))'}},
		{'count': 6, 'sum': {'rowsRead': 0, 'rowsWritten': 18, 'queryDurationMs': 1.26}, 'dimensions': {'query': 'INSERT OR REPLACE INTO pyramid_shards VALUES (?, ?)'}},
	]
	monkeypatch.setattr(gbfs_perf, 'graphql', lambda q, v: calls.append((q, v)) or {'viewer': {'accounts': [{'d1QueriesAdaptiveGroups': groups}]}})
	monkeypatch.setattr(gbfs_perf, 'err', lambda *a: None)
	result = CliRunner().invoke(gbfs_perf.gbfs_d1_top, ['-s', '2026-12-31T00:00:00Z', '-u', '2026-12-31T01:00:00Z', '-o', 'written', '-n', '5', '-w', '40'])
	assert result.exit_code == 0, result.output
	assert [calls[0][1], calls[0][0].split('\n')[1]] == [
		{'a': 'acct', 'db': '845e34bb-d138-4076-9955-5909e30d4323', 's': '2026-12-31T00:00:00Z', 'u': '2026-12-31T01:00:00Z'},
		'  d1QueriesAdaptiveGroups(limit: 5, filter: {databaseId: $db, datetime_geq: $s, datetime_lt: $u}, orderBy: [sum_rowsWritten_DESC]) {',
	]
	assert result.stdout.split('\n') == [
		'  calls   rows read    written     SQL ms  ms/call  statement',
		'     73         219          0       12.3     0.17  SELECT fp, schema FROM "pyramid_rg_schem',
		'      6           0         18        1.3     0.21  INSERT OR REPLACE INTO pyramid_shards VA',
		'',
	]
