from datetime import datetime, timezone

from ctbk.gbfs_cli import du_merge, du_prefix, du_tally


def utc(day: int) -> datetime:
    return datetime(2026, 12, day, tzinfo=timezone.utc)


def test_du_prefix_truncates_to_depth_and_keeps_short_keys_whole():
    assert [du_prefix(k, 2) for k in [
        'avail/1m/6h/2026-12-30T12.parquet',
        'avail/1m/',
        'gbfs/x.json',
        'top.json',
    ]] == [
        'avail/1m/',
        'avail/1m/',
        'gbfs/x.json',
        'top.json',
    ]


def test_du_tally_counts_all_and_since_separately():
    objs = [
        ('avail/1m/a.parquet', 100, utc(1)),
        ('avail/1m/b.parquet', 200, utc(15)),
        ('avail/2m/c.parquet', 50, utc(14)),
        ('top.json', 7, utc(20)),
    ]
    assert du_tally(objs, 2, utc(14)) == {
        'avail/1m/': [2, 300, 1, 200],
        'avail/2m/': [1, 50, 1, 50],
        'top.json': [1, 7, 1, 7],
    }
    assert du_tally(objs, 1, None) == {
        'avail/': [3, 350, 0, 0],
        'top.json': [1, 7, 0, 0],
    }


def test_du_merge_sums_and_orders_by_recent_bytes_then_bytes_then_prefix():
    assert du_merge([
        {'a/': [1, 10, 0, 0], 'b/': [2, 500, 1, 5]},
        {'a/': [3, 30, 2, 20], 'c/': [1, 900, 0, 0], 'd/': [1, 900, 0, 0]},
    ]) == [
        ('a/', 4, 40, 2, 20),
        ('b/', 2, 500, 1, 5),
        ('c/', 1, 900, 0, 0),
        ('d/', 1, 900, 0, 0),
    ]
