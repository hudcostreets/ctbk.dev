from datetime import date

import pytest
from click.testing import CliRunner, Result

from ctbk import gbfs_pending
from ctbk.gbfs_pending import bundled_days, pending_days, pending_days_cmd

TODAY = date(2026, 12, 4)


def test_pending_days_all_bundled():
    bundled = {'2026-12-01', '2026-12-02', '2026-12-03'}
    assert pending_days(TODAY, 3, bundled) == []


def test_pending_days_dropped_trigger_and_partial_run():
    # 12-02: GitHub dropped its trigger; 12-03: compacted, but the run failed before its `/day` bundle
    bundled = {'2026-11-30', '2026-12-01'}
    assert pending_days(TODAY, 4, bundled) == ['2026-12-02', '2026-12-03']


def test_pending_days_excludes_today_and_older_days():
    # Today is open; 11-27 is past the lookback, so it never reports
    assert pending_days(TODAY, 2, set()) == ['2026-12-02', '2026-12-03']


class FakePaginator:
    def __init__(self, pages: list[list[str]]):
        self.pages = pages
        self.calls = []

    def paginate(self, **kw):
        self.calls.append(kw)
        return [{'Contents': [{'Key': k} for k in keys]} for keys in self.pages]


class FakeClient:
    def __init__(self, paginator: FakePaginator):
        self.paginator = paginator

    def get_paginator(self, op: str):
        assert op == 'list_objects_v2'
        return self.paginator


def test_bundled_days_lists_from_since():
    pag = FakePaginator([
        ['gbfs/avail/raw/day/2026-11-27.parquet', 'gbfs/avail/raw/day/2026-11-28.parquet'],
        ['gbfs/avail/raw/day/2026-12-01.parquet', 'gbfs/avail/raw/day/README.md'],
    ])
    assert bundled_days(FakeClient(pag), 'ctbk', date(2026, 11, 27)) == {'2026-11-27', '2026-11-28', '2026-12-01'}
    assert pag.calls == [{
        'Bucket': 'ctbk',
        'Prefix': 'gbfs/avail/raw/day/',
        'StartAfter': 'gbfs/avail/raw/day/2026-11-26.parquet',
    }]


@pytest.fixture
def run(monkeypatch):
    """Run `pending-days -k 3` on 2026-12-11, with 12-08 and 12-09 bundled and 12-10 pending."""
    pag = FakePaginator([['gbfs/avail/raw/day/2026-12-08.parquet', 'gbfs/avail/raw/day/2026-12-09.parquet']])
    monkeypatch.setattr(gbfs_pending, 'utc_today', lambda: date(2026, 12, 11))
    monkeypatch.setattr(gbfs_pending, '_r2_client', lambda: (FakeClient(pag), 'ctbk'))

    def run(*days: str) -> Result:
        return CliRunner().invoke(pending_days_cmd, ['-k', '3', *days])

    return run


def test_cmd_no_days_prints_pending(run):
    res = run()
    assert (res.exit_code, res.output.splitlines()) == (0, ['2026-12-10'])


def test_cmd_named_days_join_pending_oldest_first(run):
    # 12-04 is past the lookback, 12-09 is already bundled, 12-10 is both named and pending
    res = run('2026-12-10', '2026-12-09', '2026-12-04')
    assert (res.exit_code, res.output.splitlines()) == (0, ['2026-12-04', '2026-12-09', '2026-12-10'])


def test_cmd_rejects_open_day(run):
    res = run('2026-12-09', '2026-12-11')
    assert (res.exit_code, res.stdout, res.stderr.splitlines()[-1]) == (
        2, '', 'Error: Invalid value: not closed yet (UTC): 2026-12-11',
    )


def test_cmd_rejects_malformed_day(run):
    res = run('2026-12-4x')
    assert (res.exit_code, res.stdout, res.stderr.splitlines()[-1]) == (
        2, '', "Error: Invalid value for '[DAYS]...': '2026-12-4x' does not match the format '%Y-%m-%d'.",
    )
