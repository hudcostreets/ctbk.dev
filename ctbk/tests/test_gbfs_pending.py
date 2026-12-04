from datetime import date

from ctbk.gbfs_pending import bundled_days, pending_days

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
