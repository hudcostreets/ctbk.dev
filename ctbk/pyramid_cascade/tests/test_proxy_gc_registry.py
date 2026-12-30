"""`ProxyGcRegistry`: the GC's registry over the api worker's `gc_rows` /
`gc_delete` ops, and its use by the GC sweep and the tick Lambda."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from pyrmts import MemStorage

from ctbk.pyramid_cascade import lambda_exec
from ctbk.pyramid_cascade.d1_http import GcRefused, ProxyGcRegistry
from ctbk.pyramid_cascade.gc import gc_sweep

H = 3_600_000
T0 = int(datetime(2026, 4, 8, tzinfo=timezone.utc).timestamp() * 1000)


def row(tier: str, dur: str, start: int, end: int, label: str) -> dict:
    return {'tier': tier, 'shard_dur': dur, 'period_start': start, 'period_end': end,
            'key': f'avail-v6/{tier}/{dur}/{label}.parquet', 'written_at': end}


class FakeWorker:
    """The worker's `gc_rows` / `gc_delete` semantics (`registry_gc.ts`) over
    an in-memory table; records each request body."""

    def __init__(self, rows: list[dict], cover: set[str] = frozenset()) -> None:
        self.rows = sorted(rows, key=lambda r: (r['tier'], r['shard_dur'], r['period_start']))
        self.cover = cover
        self.bodies: list[dict] = []

    def __call__(self, body: dict) -> dict:
        self.bodies.append(body)
        assert body['pyramid'] == 'avail-v6'
        if body['op'] == 'gc_rows':
            after = tuple(body['after']) if 'after' in body else None
            rows = [r for r in self.rows if after is None or (r['tier'], r['shard_dur'], r['period_start']) > after][:body['limit']]
            last = rows[-1] if rows else None
            return {'rows': rows, 'next': [last['tier'], last['shard_dur'], last['period_start']] if len(rows) == body['limit'] else None}
        assert body['op'] == 'gc_delete' and len(body['rows']) <= 100
        out = {'pyramid': 'avail-v6', 'deleted': [], 'missing': [], 'refused': []}
        for d in body['rows']:
            if d['key'] in self.cover:
                out['refused'].append({'key': d['key'], 'reason': 'in-cover'})
                continue
            match = [r for r in self.rows if (r['tier'], r['shard_dur'], r['period_start'], r['key']) == (d['tier'], d['shard_dur'], d['period_start'], d['key'])]
            for r in match:
                self.rows.remove(r)
            out['deleted' if match else 'missing'].append(d['key'])
        return out


ROWS = [
    row('1m', '1h', T0, T0 + H, '2026-04-08T00'),
    row('1m', '1h', T0 + H, T0 + 2 * H, '2026-04-08T01'),
    row('1m', '1h', T0 + 2 * H, T0 + 3 * H, '2026-04-08T02'),
    row('1m', '3h', T0, T0 + 3 * H, '2026-04-08T00'),
    row('2m', '1h', T0, T0 + H, '2026-04-08T00'),
]


def test_rows_pages_and_remembers_slots():
    worker = FakeWorker(ROWS)
    reg = ProxyGcRegistry('avail-v6', post=worker, page=2)
    assert reg.rows('avail-v6') == worker.rows
    assert worker.bodies == [
        {'op': 'gc_rows', 'pyramid': 'avail-v6', 'limit': 2},
        {'op': 'gc_rows', 'pyramid': 'avail-v6', 'limit': 2, 'after': ['1m', '1h', T0 + H]},
        {'op': 'gc_rows', 'pyramid': 'avail-v6', 'limit': 2, 'after': ['1m', '3h', T0]},
    ]
    with pytest.raises(ValueError, match=r"^ProxyGcRegistry\('avail-v6'\) asked for 'smg-v1'$"):
        reg.rows('smg-v1')


def test_delete_keys_by_slot_and_key_in_batches():
    worker = FakeWorker(ROWS)
    reg = ProxyGcRegistry('avail-v6', post=worker, batch=2)
    reg.rows('avail-v6')
    keys = [ROWS[0]['key'], ROWS[1]['key'], ROWS[4]['key']]
    worker.rows.remove(ROWS[4])   # deleted concurrently
    worker.bodies.clear()
    reg.delete_keys(keys)
    assert worker.bodies == [
        {'op': 'gc_delete', 'pyramid': 'avail-v6', 'rows': [
            {'tier': '1m', 'shard_dur': '1h', 'period_start': T0, 'key': 'avail-v6/1m/1h/2026-04-08T00.parquet'},
            {'tier': '1m', 'shard_dur': '1h', 'period_start': T0 + H, 'key': 'avail-v6/1m/1h/2026-04-08T01.parquet'},
        ]},
        {'op': 'gc_delete', 'pyramid': 'avail-v6', 'rows': [
            {'tier': '2m', 'shard_dur': '1h', 'period_start': T0, 'key': 'avail-v6/2m/1h/2026-04-08T00.parquet'},
        ]},
    ]
    assert (reg.deleted, reg.missing, reg.refused) == (keys[:2], keys[2:], [])
    assert [r['key'] for r in worker.rows] == [ROWS[2]['key'], ROWS[3]['key']]


def test_delete_keys_refuses_keys_it_did_not_read():
    worker = FakeWorker(ROWS)
    reg = ProxyGcRegistry('avail-v6', post=worker)
    reg.rows('avail-v6')
    worker.bodies.clear()
    with pytest.raises(ValueError, match=r"^delete_keys: 1 key\(s\) not in the last rows\(\) read, e\.g\. 'avail-v6/1m/1h/x\.parquet'$"):
        reg.delete_keys([ROWS[0]['key'], 'avail-v6/1m/1h/x.parquet'])
    assert worker.bodies == []


def test_refusals_raise_after_every_batch_is_sent():
    worker = FakeWorker(ROWS, cover={ROWS[0]['key']})
    reg = ProxyGcRegistry('avail-v6', post=worker, batch=1)
    reg.rows('avail-v6')
    with pytest.raises(GcRefused, match=r"^1 row\(s\) refused, e\.g\. \{'key': 'avail-v6/1m/1h/2026-04-08T00\.parquet', 'reason': 'in-cover'\}$"):
        reg.delete_keys([ROWS[0]['key'], ROWS[1]['key']])
    assert reg.deleted == [ROWS[1]['key']]
    assert [r['key'] for r in worker.rows] == [ROWS[0]['key'], ROWS[2]['key'], ROWS[3]['key'], ROWS[4]['key']]


CONFIG = """
storage: { type: s3, bucket: x, key: "avail-v6/{tier}/{shard}/{period}.parquet" }
axis: time
binCol: dt
dims:
  - { name: s2_cell, type: string }
metrics:
  - { name: bikes, monoid: histogram }
tiers:
  - { name: 1m, bin: 1min, shards: [1h], lambda_shards: [3h] }
"""


def test_sweep_deletes_superseded_rows_through_the_proxy():
    """`gc.gc_sweep` over the proxy registry: the three 1h tiles under the
    registered 3h tile go (R2 object, then row); the cover (the 3h tile and
    the trailing 1h tile) stays."""
    rows = [
        *ROWS[:4],
        row('1m', '1h', T0 + 3 * H, T0 + 4 * H, '2026-04-08T03'),
    ]
    worker = FakeWorker(rows)
    storage = MemStorage()
    for r in rows:
        storage.put(r['key'], b'x')
    now = datetime.fromtimestamp((T0 + 4 * H) / 1000, timezone.utc) + timedelta(minutes=20)
    report = gc_sweep(CONFIG, pyramid_name='avail-v6', now=now, registry=ProxyGcRegistry('avail-v6', post=worker), storage=storage)
    assert (report.eligible, report.deleted, report.skipped) == (3, 3, {})
    assert [r['key'] for r in worker.rows] == ['avail-v6/1m/1h/2026-04-08T03.parquet', 'avail-v6/1m/3h/2026-04-08T00.parquet']
    assert sorted(storage.list('avail-v6/')) == ['avail-v6/1m/1h/2026-04-08T03.parquet', 'avail-v6/1m/3h/2026-04-08T00.parquet']


class TestLambdaGcRegistry:
    def app(self, monkeypatch):
        monkeypatch.setattr(lambda_exec, '_build_context', lambda config_yaml: ('pyramid', 'r2', 'raw_fill'))
        return lambda_exec.build_lambda_app('', 'avail-v6')

    def test_proxy_registry_when_configured(self, monkeypatch):
        monkeypatch.setenv('CTBK_REGISTRY_URL', 'https://api.example')
        monkeypatch.setenv('CTBK_REGISTRY_SECRET', 's')
        app = self.app(monkeypatch)
        assert (type(app.gc_registry), app.gc_registry.pyramid_name, app.gc_raw_prefixes, app.gc_max_deletes) == (
            ProxyGcRegistry, 'avail-v6', ('gbfs/',), 1000,
        )

    def test_no_registry_without_the_proxy(self, monkeypatch):
        monkeypatch.delenv('CTBK_REGISTRY_URL', raising=False)
        monkeypatch.delenv('CTBK_REGISTRY_SECRET', raising=False)
        assert self.app(monkeypatch).gc_registry is None
