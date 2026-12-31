"""Writers index shards as they write them, per the config's `rowGroupIndex` (`ctbk/pyramid_cascade/rgi.py`; the
Batch engine's `ctbk_engine_src.rgi_sink`), so serving never meets an unindexed big footer."""
import importlib.util
import io
import json
from dataclasses import replace
from hashlib import md5
from pathlib import Path
from urllib.error import HTTPError

import pyarrow as pa
import pyarrow.parquet as pq
from pytest import raises
from pyrmts import MemRowGroupIndexSink, MemStorage, parse_pyramid_yaml
from pyrmts.row_group_index import footer_length

from ctbk.pyramid_cascade import d1_http
from ctbk.pyramid_cascade.rgi import indexing_storage, proxy_post

ROOT = Path(__file__).parents[3]
CASES = json.loads((ROOT / 'gbfs/api/src/fixtures/rgi-policy-cases.json').read_text())


def config(name: str):
    return parse_pyramid_yaml((ROOT / 'configs' / 'pyramids' / f'{name}.yaml').read_text())


def shard() -> bytes:
    t = pa.table({
        'dt': pa.array([0, 60_000, 120_000, 180_000], pa.timestamp('ms', tz='UTC')),
        's2_cell': ['a', 'a', 'b', 'c'],
        'n': [1, 2, 3, 4],
    })
    buf = io.BytesIO()
    pq.write_table(t, buf, row_group_size=2)
    return buf.getvalue()


DATA = shard()


def fill_shape(fill: dict) -> dict:
    """A fill without its clock (`filledAt`) or schema fingerprint; its schema as column names, its row-group chunks
    flattened to rows."""
    rest = {k: v for k, v in fill.items() if k not in ('filledAt', 'schema', 'fp', 'rowGroups')}
    return {
        **rest,
        'columns': [c['name'] for c in json.loads(fill['schema'])['schema'][1:]],
        'rowGroups': [rg for chunk in fill['rowGroups'] for rg in json.loads(chunk)],
    }


def expected_fill(key: str, stats: list[dict]) -> dict:
    return {
        'key': key,
        'etag': md5(DATA).hexdigest(),
        'size': len(DATA),
        'nRgs': 2,
        'columns': ['dt', 's2_cell', 'n'],
        'rowGroups': [[0, 0, 2, stats[0], [4, 106, 61, 106]], [1, 2, 2, stats[1], [277, 106, 66, 106]]],
    }


SUB_DAY = 'avail-v6/1m/12h/2026-12-30T00.parquet'
DAY = 'avail-v6/1m/2d/2026-12-28.parquet'
AVAIL_STATS = [{'dt': [0, 60000], 's2_cell': ['a', 'a']}, {'dt': [120000, 180000], 's2_cell': ['b', 'c']}]


def config_for(key: str):
    """The config `key` is written under: the one whose key template's literal prefix is the longest that starts it."""
    configs = [config(p.stem) for p in sorted((ROOT / 'configs' / 'pyramids').glob('*.yaml'))]
    by_prefix = {c.keyTemplate.split('{')[0]: c for c in configs}
    assert len(by_prefix) == len(configs)
    prefixes = [p for p in by_prefix if key.startswith(p)]
    return by_prefix[max(prefixes, key=len)] if prefixes else None


def indexed_with_a_small_footer(key: str) -> bool:
    cfg = config_for(key)
    if cfg is None:
        return False
    sink = MemRowGroupIndexSink()
    indexing_storage(MemStorage(), cfg, sink=sink).put(key, DATA)
    return key in sink.fills


def test_writers_index_the_shards_the_api_exempts():
    """The api's read-side fill floor exempts the shards writers index at any footer size (`minIndexRgs`); both are
    held to `rgi-policy-cases.json`'s keys."""
    keys = CASES['always'] + CASES['bySize']
    assert {k: indexed_with_a_small_footer(k) for k in keys} == {
        **dict.fromkeys(CASES['always'], True),
        **dict.fromkeys(CASES['bySize'], False),
    }


def test_writes_index_big_footers_and_the_always_indexed_shards():
    sink = MemRowGroupIndexSink()
    storage = indexing_storage(MemStorage(), config('avail-v6'), sink=sink)
    assert footer_length(DATA) < config('avail-v6').row_group_index.indexMinFooterBytes
    assert storage.put(SUB_DAY, DATA) == md5(DATA).hexdigest()
    storage.put(DAY, DATA)
    assert {k: fill_shape(f) for k, f in sink.fills.items()} == {DAY: expected_fill(DAY, AVAIL_STATS)}


def test_the_footer_floor_comes_from_the_config():
    cfg = config('avail-v6')
    n = footer_length(DATA)

    def fills_at(floor: int) -> list[str]:
        sink = MemRowGroupIndexSink()
        at = replace(cfg, row_group_index=replace(cfg.row_group_index, indexMinFooterBytes=floor))
        indexing_storage(MemStorage(), at, sink=sink).put(SUB_DAY, DATA)
        return list(sink.fills)

    assert fills_at(n) == [SUB_DAY]
    assert fills_at(n + 1) == []


def test_stats_cols_come_from_the_config():
    sink = MemRowGroupIndexSink()
    key = 'rides/start/15m/1d/2025-06-10.0123456789ab.parquet'
    indexing_storage(MemStorage(), config('rides-start'), sink=sink).put(key, DATA)
    # `statsCols: [dt, cell]`: this shard has no `cell`, so only `dt` is kept.
    assert {k: fill_shape(f) for k, f in sink.fills.items()} == {
        key: expected_fill(key, [{'dt': [0, 60000]}, {'dt': [120000, 180000]}]),
    }


def test_stored_shards_index_from_their_footers():
    """`ctbk gbfs lambda reconcile` indexes stranded shards (`index_stored`) before registering them."""
    sink = MemRowGroupIndexSink()
    inner = MemStorage()
    inner.put(DAY, DATA)
    assert indexing_storage(inner, config('avail-v6'), sink=sink).index_stored(DAY) is not None
    assert {k: fill_shape(f) for k, f in sink.fills.items()} == {DAY: expected_fill(DAY, AVAIL_STATS)}


def test_configs_without_a_block_write_unindexed():
    storage = MemStorage()
    assert config('rides-tl-start').row_group_index is None
    assert indexing_storage(storage, config('rides-tl-start')) is storage


def test_proxy_post_needs_the_registry(monkeypatch):
    monkeypatch.delenv('CTBK_REGISTRY_URL', raising=False)
    monkeypatch.setenv('CTBK_REGISTRY_SECRET', 's')
    with raises(RuntimeError) as e:
        proxy_post({'key': DAY})
    assert str(e.value) == f"row-group index: CTBK_REGISTRY_URL / CTBK_REGISTRY_SECRET unset, so {DAY} can't be indexed"


def test_proxy_post_sends_rgi_put(monkeypatch):
    monkeypatch.setenv('CTBK_REGISTRY_URL', 'https://registry.test')
    monkeypatch.setenv('CTBK_REGISTRY_SECRET', 's')
    posted = []
    monkeypatch.setattr(d1_http, '_proxy_post_retrying', lambda body: posted.append(body) or {})
    fill = {'key': DAY, 'nRgs': 2}
    proxy_post(fill)
    assert posted == [{'op': 'rgi_put', 'fill': fill}]


def load_engine_src():
    spec = importlib.util.spec_from_file_location('ctbk_engine_src', ROOT / 'gbfs' / 'engine' / 'ctbk_engine_src.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_engine_sink_needs_the_registry(monkeypatch):
    monkeypatch.setenv('CTBK_REGISTRY_URL', 'https://registry.test')
    monkeypatch.delenv('CTBK_REGISTRY_SECRET', raising=False)
    with raises(RuntimeError) as e:
        load_engine_src().rgi_sink()
    assert str(e.value) == "rgi_sink: CTBK_REGISTRY_SECRET unset; written shards can't be indexed"


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_engine_sink_posts_rgi_put_retrying_5xx(monkeypatch):
    import time
    import urllib.request
    monkeypatch.setenv('CTBK_REGISTRY_URL', 'https://registry.test')
    monkeypatch.setenv('CTBK_REGISTRY_SECRET', 's')
    sink = load_engine_src().rgi_sink()
    sent, statuses = [], [503, 200]

    def urlopen(req, timeout):
        sent.append((req.full_url, dict(req.header_items()), json.loads(req.data), timeout))
        if (status := statuses.pop(0)) != 200:
            raise HTTPError(req.full_url, status, 'unavailable', {}, None)
        return Resp(b'{"key": "k", "n_rgs": 2}')

    monkeypatch.setattr(urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(time, 'sleep', lambda s: None)
    fill = {'key': DAY, 'nRgs': 2}
    sink.put(fill)
    headers = {'Authorization': 'Bearer s', 'Content-type': 'application/json', 'User-agent': 'ctbk-engine/1.0'}
    assert sent == [('https://registry.test/api/registry', headers, {'op': 'rgi_put', 'fill': fill}, 60)] * 2
