"""`ctbk update`: the monthly ingest's step sequence."""
from ctbk.stage_dag import _infer_stage
from ctbk.update import update


def test_monthly_update_refreshes_station_history_and_its_www_assets(monkeypatch):
    calls = []
    monkeypatch.setattr('ctbk.update.run', lambda *args, **kwargs: calls.append(args))
    update.callback.__wrapped__(ym='202611', dry_run=True, no_station_harmonize=False, no_www=False)
    assert calls == [
        ('ctbk', 'norm', 'create', '202611'),
        ('ctbk', 'cons', 'create', '202611'),
        ('ctbk', 'smh', 'create', '-gil', '202611'),
        ('ctbk', 'smh', 'create', '-gin', '202611'),
        ('ctbk', 'station-harmonize', 'create', '-p'),
        ('cp', 's3/ctbk/stations/station-births.json', 'www/public/assets/station-births.json'),
        ('ctbk', 'station-harmonize', 'gaps', '-n', '0', '-o', 'www/public/assets/station-closures.json'),
        ('ctbk', 'agg', 'create', '-ge', '-ac', '202611'),
        ('ctbk', 'agg', 'create', '-gse', '-ac', '202611'),
        ('ctbk', 'agg', 'create', '-g', 'ymrgtb', '-acd', '202611'),
        ('ctbk', 'agg', 'create', '-g', 'ymrgtbs', '-acd', '202611'),
        ('ctbk', 'agg', 'create', '-g', 'ymrgtbe', '-acd', '202611'),
        ('ctbk', 'sm', 'create', '202611'),
        ('ctbk', 'spj', 'create', '202611'),
        ('node', 'www/scripts/gen-station-urls.js'),
        ('ctbk', 'dag', '-fjson', '-o', 'www/public/assets/dag.json'),
    ]


def test_observations_cache_is_the_harmonize_stage():
    path = 's3/ctbk/stations/station-observations.parquet'
    assert _infer_stage({'cmd': 'ctbk station-harmonize create'}, path) == 'station-harmonize'
    assert _infer_stage({'cmd': None}, path) == 'station-harmonize'
