import pytest

from ctbk.gbfs_cli import _engine_submit_cmd


def smg_fill_cmd(*flags: str) -> list[str]:
	return [
		'pyrmts-engine', 'batch', 'submit',
		'-n', 'smg-v1',
		'-w', '12h',
		'-g', '2048',
		'-s', 's2_cell,dt',
		'-m', 's3://ctbk/smg-v1/manifest.jsonl',
		'-r', '2026-04-07T01:15/2026-12-27T00:00',
		'-f',
		'-x', 'ctbk_engine_src:smg_daily',
		*flags,
		's3://ctbk/smg-v1/config.yaml',
	]


@pytest.mark.parametrize('on_demand, watch, flags', [
	(False, False, []),
	(True, False, ['-O']),
	(True, True, ['-O', '-W']),
])
def test_engine_submit_cmd_on_demand(monkeypatch, on_demand: bool, watch: bool, flags: list[str]) -> None:
	monkeypatch.delenv('R2_BUCKET', raising=False)
	cmd = _engine_submit_cmd(
		'smg-v1',
		fill=True,
		range_='2026-04-07T01:15/2026-12-27T00:00',
		scratch_prefix='smg-v1',
		source_spec='ctbk_engine_src:smg_daily',
		rg_size=2048,
		on_demand=on_demand,
		watch=watch,
	)
	assert cmd == smg_fill_cmd(*flags)
