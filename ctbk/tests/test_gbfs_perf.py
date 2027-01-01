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
