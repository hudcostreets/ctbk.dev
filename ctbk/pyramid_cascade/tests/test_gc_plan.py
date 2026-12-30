"""`gc_plan`: the read-only GC plan runs `pyrmts_ops.gc_sweep` over
snapshots to a fixpoint and checks each candidate's coverage."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from pyrmts import MemStorage, merge_lambda_shards, parse_pyramid_yaml, pyramid_from_config
from pyrmts_engine.materialize import shard_key

from ctbk.pyramid_cascade.gc_plan import Obj, gaps, plan_gc, rest_rows, rung_stats, summarize, write_plan

# Ladders whose shard_dur strings sort child-first (1m: `10min` < `1h` < `6h`)
# and parent-first (2m: `1h` < `2h` < `30min`): the sweep visits rows in
# primary-key order, so the order decides which parent a row is judged by.
YAML = """
storage: { type: s3, bucket: x, key: "p/{tier}/{shard}/{period}.parquet" }
axis: time
binCol: dt
dims:
  - { name: s2_cell, type: string }
metrics:
  - { name: bikes, monoid: histogram }
tiers:
  - { name: 1m, bin: 1min, shards: [10min, 1h], lambda_shards: [6h] }
  - { name: 2m, bin: 2min, shards: [30min, 1h], lambda_shards: [2h] }
"""

GENESIS = datetime(2026, 4, 7, tzinfo=timezone.utc)
NOW = GENESIS + timedelta(hours=5, minutes=14)
PYR = pyramid_from_config(merge_lambda_shards(parse_pyramid_yaml(YAML)), MemStorage())
DURS = {'10min': timedelta(minutes=10), '30min': timedelta(minutes=30), '1h': timedelta(hours=1), '2h': timedelta(hours=2), '6h': timedelta(hours=6)}


def ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def at(h: int, m: int = 0) -> datetime:
    return GENESIS + timedelta(hours=h, minutes=m)


def key(tier: str, dur: str, start: datetime) -> str:
    return shard_key(PYR, tier, dur, start)


def row(tier: str, dur: str, start: datetime, written_at: datetime | None = None) -> dict:
    end = start + DURS[dur]
    return {
        'tier': tier, 'shard_dur': dur, 'period_start': ms(start), 'period_end': ms(end),
        'key': key(tier, dur, start), 'written_at': ms(written_at or end),
    }


# Primary-key order (tier, shard_dur, period_start), as the registry returns them.
ROWS = [
    row('1m', '10min', at(0)),       # parent 1h@00 (cover)
    row('1m', '10min', at(2)),       # only registered parent: the future 6h@00
    row('1m', '1h', at(0)),          # cover
    row('1m', '1h', at(1)),          # cover
    row('1m', '6h', at(0), written_at=at(4)),  # mid-period registration
    row('2m', '1h', at(0)),          # parent 2h@00 (cover)
    row('2m', '1h', at(2)),          # no R2 object; parent 2h@02 (cover)
    row('2m', '1h', at(4)),          # cover
    row('2m', '2h', at(0)),          # cover
    row('2m', '2h', at(2)),          # cover
    row('2m', '30min', at(0)),       # first parent (1h@00) goes earlier in the same sweep
    row('2m', '30min', at(4, 30)),   # ends 05:00, inside the 15-min grace at 05:14
]
OBJECTS = {
    **{r['key']: Obj(size=100 + i) for i, r in enumerate(ROWS) if r['key'] != key('2m', '1h', at(2))},
    key('1m', '1h', at(3)): Obj(size=7),            # expected cover, not yet registered
    key('2m', '30min', at(1)): Obj(size=9),         # outside the cover, never registered
    'p/config.yaml': Obj(size=3),
}


def plan():
    return plan_gc(YAML, pyramid_name='p', genesis=GENESIS, rows=ROWS, objects=OBJECTS, now=NOW)


def test_rounds_to_fixpoint():
    p = plan()
    assert p.rounds == [
        {'eligible': 7, 'deleted': 5, 'heads': 5, 'skipped': {'parent-not-on-storage': 1, 'within-grace': 1}},
        {'eligible': 2, 'deleted': 1, 'heads': 1, 'skipped': {'within-grace': 1}},
        {'eligible': 1, 'deleted': 0, 'heads': 0, 'skipped': {'within-grace': 1}},
    ]
    assert [(c.key, c.round, c.future, c.size) for c in p.candidates] == [
        ('p/1m/10min/2026-04-07T00-00.parquet', 1, False, 100),
        ('p/1m/10min/2026-04-07T02-00.parquet', 1, False, 101),
        ('p/1m/6h/2026-04-07T00.parquet', 1, True, 104),
        ('p/2m/1h/2026-04-07T00.parquet', 1, False, 105),
        ('p/2m/1h/2026-04-07T02.parquet', 1, False, None),
        ('p/2m/30min/2026-04-07T00-00.parquet', 2, False, 110),
    ]


def test_capped_sweeps():
    """Each sweep stops deleting at `max_deletes`; the rest wait for later sweeps."""
    p = plan_gc(YAML, pyramid_name='p', genesis=GENESIS, rows=ROWS, objects=OBJECTS, now=NOW, max_deletes=2)
    assert p.rounds == [
        {'eligible': 7, 'deleted': 2, 'heads': 2, 'skipped': {'budget': 5}},
        {'eligible': 5, 'deleted': 2, 'heads': 1, 'skipped': {'budget': 3}},
        {'eligible': 3, 'deleted': 2, 'heads': 2, 'skipped': {'budget': 1}},
        {'eligible': 1, 'deleted': 0, 'heads': 0, 'skipped': {'within-grace': 1}},
    ]
    assert [(c.key, c.round) for c in p.candidates] == [
        ('p/1m/10min/2026-04-07T00-00.parquet', 1),
        ('p/1m/10min/2026-04-07T02-00.parquet', 1),
        ('p/1m/6h/2026-04-07T00.parquet', 2),
        ('p/2m/1h/2026-04-07T00.parquet', 2),
        ('p/2m/1h/2026-04-07T02.parquet', 3),
        ('p/2m/30min/2026-04-07T00-00.parquet', 3),
    ]


def test_coverage_of_candidates():
    """10min@02:00's only registered parent was the future 6h@00, deleted
    after it in the same sweep: its period is left uncovered. The future
    6h@00's span up to now is covered only until 02:00."""
    p = plan()
    assert [(c.key, g) for c, g in p.uncovered] == [
        ('p/1m/10min/2026-04-07T02-00.parquet', [(ms(at(2)), ms(at(2, 10)))]),
    ]
    assert [(c.key, g) for c, g in p.future_uncovered] == [
        ('p/1m/6h/2026-04-07T00.parquet', [(ms(at(2)), ms(NOW))]),
    ]


def test_registry_vs_storage():
    p = plan()
    assert [r['key'] for r in p.missing_objects()] == ['p/2m/1h/2026-04-07T02.parquet']
    assert p.unregistered() == [
        ('p/1m/1h/2026-04-07T03.parquet', 'expected'),
        ('p/2m/30min/2026-04-07T01-00.parquet', 'scaffold'),
        ('p/config.yaml', 'other'),
    ]
    assert [e.key for e in p.expected_unregistered()] == [
        'p/1m/1h/2026-04-07T02.parquet',
        'p/1m/1h/2026-04-07T03.parquet',
        'p/1m/1h/2026-04-07T04.parquet',
        'p/1m/10min/2026-04-07T05-00.parquet',
    ]
    assert [r['key'] for r in p.kept] == [
        'p/1m/1h/2026-04-07T00.parquet',
        'p/1m/1h/2026-04-07T01.parquet',
        'p/2m/1h/2026-04-07T04.parquet',
        'p/2m/2h/2026-04-07T00.parquet',
        'p/2m/2h/2026-04-07T02.parquet',
        'p/2m/30min/2026-04-07T04-30.parquet',
    ]


def test_rung_stats():
    assert sorted(rung_stats(plan()), key=lambda s: (s['tier'], s['shard_dur'])) == [
        {'tier': '1m', 'shard_dur': '10min', 'registered': 2, 'registered_bytes': 201, 'cover': 0, 'candidates': 2, 'candidate_bytes': 201, 'kept_other': 0},
        {'tier': '1m', 'shard_dur': '1h', 'registered': 2, 'registered_bytes': 205, 'cover': 2, 'candidates': 0, 'candidate_bytes': 0, 'kept_other': 0},
        {'tier': '1m', 'shard_dur': '6h', 'registered': 1, 'registered_bytes': 104, 'cover': 0, 'candidates': 1, 'candidate_bytes': 104, 'kept_other': 0},
        {'tier': '2m', 'shard_dur': '1h', 'registered': 3, 'registered_bytes': 212, 'cover': 1, 'candidates': 2, 'candidate_bytes': 105, 'kept_other': 0},
        {'tier': '2m', 'shard_dur': '2h', 'registered': 2, 'registered_bytes': 217, 'cover': 2, 'candidates': 0, 'candidate_bytes': 0, 'kept_other': 0},
        {'tier': '2m', 'shard_dur': '30min', 'registered': 2, 'registered_bytes': 221, 'cover': 0, 'candidates': 1, 'candidate_bytes': 110, 'kept_other': 1},
    ]


def test_gaps():
    merged = [(0, 10), (20, 30), (40, 50)]
    assert gaps(merged, 0, 10) == []
    assert gaps(merged, 5, 25) == [(10, 20)]
    assert gaps(merged, 0, 60) == [(10, 20), (30, 40), (50, 60)]
    assert gaps(merged, 32, 38) == [(32, 38)]
    assert gaps([], 1, 2) == [(1, 2)]


def test_rest_rows_pages_by_primary_key():
    calls: list[tuple[str, list]] = []
    data = [{'tier': '1m', 'shard_dur': '1h', 'period_start': i, 'period_end': i + 1, 'key': f'k{i}', 'written_at': 0} for i in range(5)]

    def query(sql: str, params: list) -> list[dict]:
        calls.append((sql, params))
        start = 0 if len(params) == 2 else params[3] + 1
        return data[start:start + params[-1]]

    assert rest_rows(query, 'p', page=2) == data
    cols = 'tier, shard_dur, period_start, period_end, key, written_at'
    after = f'SELECT {cols} FROM pyramid_shards WHERE pyramid = ? AND (tier, shard_dur, period_start) > (?, ?, ?) ORDER BY tier, shard_dur, period_start LIMIT ?'
    assert calls == [
        (f'SELECT {cols} FROM pyramid_shards WHERE pyramid = ? ORDER BY tier, shard_dur, period_start LIMIT ?', ['p', 2]),
        (after, ['p', '1m', '1h', 1, 2]),
        (after, ['p', '1m', '1h', 3, 2]),
    ]


def test_written_outputs(tmp_path):
    p = plan()
    summary = summarize(p, ladder=[('1m', ['10min', '1h', '6h']), ('2m', ['30min', '1h', '2h'])])
    assert {k: summary[k] for k in ('registered', 'objects', 'expected_cover', 'candidates', 'kept', 'uncovered', 'future_uncovered', 'missing_objects', 'expected_unregistered', 'unregistered', 'scaffold_rungs')} == {
        'registered': 12,
        'objects': {'n': 14, 'bytes': 1179},
        'expected_cover': 9,
        'candidates': {'n': 6, 'bytes': 520, 'future': 1, 'no_object': 1, 'recent': 5, 'by_period_end_day': {'2026-04-07': 5}},
        'kept': {'n': 6, 'cover': 5, 'bytes': 640},
        'uncovered': 1,
        'future_uncovered': 1,
        'missing_objects': {'candidates': 1, 'cover': 0, 'kept_other': 0},
        'expected_unregistered': {'n': 4, 'on_r2': 1},
        'unregistered': {'expected': {'n': 1, 'bytes': 7}, 'other': {'n': 1, 'bytes': 3}, 'scaffold': {'n': 1, 'bytes': 9}},
        'scaffold_rungs': {'2m/30min': {'n': 1, 'bytes': 9}},
    }
    assert [(r['tier'], r['shard_dur']) for r in summary['rungs']] == [
        ('1m', '10min'), ('1m', '1h'), ('1m', '6h'), ('2m', '30min'), ('2m', '1h'), ('2m', '2h'),
    ]
    write_plan(p, summary, tmp_path)
    assert (tmp_path / 'candidates.tsv').read_text().splitlines() == [
        'key\ttier\tshard_dur\tperiod_start\tperiod_end\tbytes\tkind\tround',
        'p/1m/10min/2026-04-07T00-00.parquet\t1m\t10min\t2026-04-07T00:00Z\t2026-04-07T00:10Z\t100\tsuperseded\t1',
        'p/1m/10min/2026-04-07T02-00.parquet\t1m\t10min\t2026-04-07T02:00Z\t2026-04-07T02:10Z\t101\tsuperseded\t1',
        'p/1m/6h/2026-04-07T00.parquet\t1m\t6h\t2026-04-07T00:00Z\t2026-04-07T06:00Z\t104\tfuture\t1',
        'p/2m/1h/2026-04-07T00.parquet\t2m\t1h\t2026-04-07T00:00Z\t2026-04-07T01:00Z\t105\tsuperseded\t1',
        'p/2m/1h/2026-04-07T02.parquet\t2m\t1h\t2026-04-07T02:00Z\t2026-04-07T03:00Z\t-\tsuperseded\t1',
        'p/2m/30min/2026-04-07T00-00.parquet\t2m\t30min\t2026-04-07T00:00Z\t2026-04-07T00:30Z\t110\tsuperseded\t2',
    ]
    assert (tmp_path / 'kept.tsv').read_text().splitlines() == [
        'key\ttier\tshard_dur\tperiod_start\tperiod_end\tbytes\tcover',
        'p/1m/1h/2026-04-07T00.parquet\t1m\t1h\t2026-04-07T00:00Z\t2026-04-07T01:00Z\t102\ty',
        'p/1m/1h/2026-04-07T01.parquet\t1m\t1h\t2026-04-07T01:00Z\t2026-04-07T02:00Z\t103\ty',
        'p/2m/1h/2026-04-07T04.parquet\t2m\t1h\t2026-04-07T04:00Z\t2026-04-07T05:00Z\t107\ty',
        'p/2m/2h/2026-04-07T00.parquet\t2m\t2h\t2026-04-07T00:00Z\t2026-04-07T02:00Z\t108\ty',
        'p/2m/2h/2026-04-07T02.parquet\t2m\t2h\t2026-04-07T02:00Z\t2026-04-07T04:00Z\t109\ty',
        'p/2m/30min/2026-04-07T04-30.parquet\t2m\t30min\t2026-04-07T04:30Z\t2026-04-07T05:00Z\t111\tn',
    ]
    assert (tmp_path / 'uncovered.tsv').read_text().splitlines() == [
        'key\tkind\tuncovered',
        'p/1m/10min/2026-04-07T02-00.parquet\tsuperseded\t2026-04-07T02:00Z..2026-04-07T02:10Z',
        'p/1m/6h/2026-04-07T00.parquet\tfuture\t2026-04-07T02:00Z..2026-04-07T05:14Z',
    ]
    assert (tmp_path / 'missing-objects.tsv').read_text().splitlines() == [
        'key\ttier\tshard_dur\tperiod_start\tperiod_end\tfate',
        'p/2m/1h/2026-04-07T02.parquet\t2m\t1h\t2026-04-07T02:00Z\t2026-04-07T03:00Z\tcandidate',
    ]
    assert (tmp_path / 'unregistered.tsv').read_text().splitlines() == [
        'key\tclass\tbytes\tuploaded',
        'p/1m/1h/2026-04-07T03.parquet\texpected\t7\t-',
        'p/2m/30min/2026-04-07T01-00.parquet\tscaffold\t9\t-',
        'p/config.yaml\tother\t3\t-',
    ]


def test_indexed_covering_parent_matches_the_scan():
    """Same parent as pyrmts' scan for every row of randomly registered,
    aligned tiles across a 1m-like ladder, in primary-key order; and the
    scan's answer for a tier whose rung has overlapping periods."""
    import random
    import pyrmts_ops.gc as pgc
    from pyrmts import nominal_delta_ms
    from ctbk.pyramid_cascade.gc_plan import indexed_covering_parent

    scan = pgc.covering_parent
    rnd = random.Random(7)
    t0 = ms(GENESIS)
    rows = []
    for dur in ['5min', '10min', '30min', '1h', '3h', '6h', '12h', '1d', '2d']:
        d = nominal_delta_ms(dur)
        for i in range(4 * 86_400_000 // d):
            if rnd.random() < 0.3:
                rows.append({'tier': '1m', 'shard_dur': dur, 'period_start': t0 + i * d, 'period_end': t0 + (i + 1) * d})
    rows.sort(key=lambda r: (r['shard_dur'], r['period_start']))
    overlapping = rows + [{'tier': '1m', 'shard_dur': '1h', 'period_start': t0 + 1_800_000, 'period_end': t0 + 5_400_000}]
    expected = [scan(rows, r) for r in rows]
    expected_overlapping = [scan(overlapping, r) for r in overlapping]
    with indexed_covering_parent():
        assert pgc.covering_parent is not scan
        assert [pgc.covering_parent(rows, r) for r in rows] == expected
        assert [pgc.covering_parent(overlapping, r) for r in overlapping] == expected_overlapping
    assert pgc.covering_parent is scan
    assert (len(rows), sum(p is not None for p in expected), sum(p is not None for p in expected_overlapping)) == (674, 571, 572)


def test_snapshot_round_trip(tmp_path):
    from ctbk.pyramid_cascade.gc_plan import load_snapshot, save_snapshot
    objects = {'a': Obj(size=1, mtime=NOW), 'b': Obj(size=2)}
    save_snapshot(tmp_path, ROWS, objects, NOW, ('registry: test',))
    assert load_snapshot(tmp_path) == (ROWS, objects, NOW, ('registry: test',))
