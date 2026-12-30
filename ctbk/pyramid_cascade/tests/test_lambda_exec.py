"""Tests for the Lambda executor's ctbk seams: the station-chain
container cache that keeps a warm Lambda from rebuilding shards through
a pre-change station denorm, and the tick's discovery mode.
"""
from __future__ import annotations

import io
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import s2cell

from ctbk.pyramid_cascade import lambda_exec
from ctbk.pyramid_cascade.lambda_exec import _chains

# One station whose L10 + L11 cells are in the vocab → chain = those
# cells + its `s:` identity key. `uuid-gone` maps to a short_name the
# registry no longer has, so it gets no chain.
LAT, LNG = 40.7192, -74.0432
L10, L11 = (s2cell.lat_lon_to_token(LAT, LNG, lvl) for lvl in (10, 11))
DENORM = {
    'by_uuid': {'uuid-1': 'JC013', 'uuid-gone': 'XX999'},
    'by_short_name': {'JC013': {'lat': LAT, 'lng': LNG}},
}
EXPECTED_CHAINS = {'uuid-1': [L10, L11, 's:JC013']}


class FakeR2:
    """`get_object` stub serving the station denorm; records fetches."""
    def __init__(self):
        self.fetches: list[tuple[str, str]] = []

    def get_object(self, Bucket: str, Key: str):
        self.fetches.append((Bucket, Key))
        return {'Body': io.BytesIO(json.dumps(DENORM).encode())}


class TestChainsCache:
    @pytest.fixture(autouse=True)
    def vocab(self, monkeypatch, tmp_path):
        path = tmp_path / 'station-vocab.json'
        path.write_text(json.dumps({'T': 4, 'n_stations': 1, 'cells': [L10, L11]}))
        monkeypatch.setattr(lambda_exec, '_find_vocab_file', lambda: path)
        monkeypatch.setattr(lambda_exec, '_chains_cache', None)

    def test_builds_vocab_chains(self):
        r2 = FakeR2()
        assert _chains(r2) == EXPECTED_CHAINS
        assert r2.fetches == [('ctbk', 'station-luc.json')]

    def test_cached_within_container(self):
        r2 = FakeR2()
        _chains(r2)
        _chains(r2)
        assert len(r2.fetches) == 1

    def test_fetched_after_in_past_keeps_cache(self):
        r2 = FakeR2()
        _chains(r2)
        past = datetime.now(timezone.utc) - timedelta(hours=1)
        assert _chains(r2, fetched_after=past) == EXPECTED_CHAINS
        assert len(r2.fetches) == 1

    def test_fetched_after_in_future_refetches(self):
        """A `stale_before` newer than the cached fetch = the container
        cached the OLD denorm; it must refetch before rebuilding."""
        r2 = FakeR2()
        _chains(r2)
        future = datetime.now(timezone.utc) + timedelta(hours=1)
        assert _chains(r2, fetched_after=future) == EXPECTED_CHAINS
        assert len(r2.fetches) == 2


class TestLambdaAppDiscovery:
    """The tick's discovery mode (pyrmts `specs/done/tick-discovery-without-full-list.md`):
    off the fsck slot a tick HEADs the last hour's buildable shards and
    LISTs nothing; the slot LISTs the whole prefix."""

    def app(self, monkeypatch):
        monkeypatch.setattr(lambda_exec, '_build_context', lambda config_yaml: ('pyramid', 'r2', 'raw_fill'))
        return lambda_exec.build_lambda_app('', 'avail-v6')

    def test_windowed_discovery_with_hourly_fsck(self, monkeypatch):
        app = self.app(monkeypatch)
        assert (app.discovery_window, app.fsck_every, app.fsck_slot, app.shard_index) == (
            timedelta(hours=1), '1h', timedelta(minutes=5), None,
        )

    def test_one_scheduled_tick_an_hour_is_the_fsck_slot(self, monkeypatch):
        """The v6 tick's EventBridge schedule (`infra/aws_hccs.py`) must put
        exactly one tick an hour in the fsck slot; with none, older gaps
        and stranded shards would never be found."""
        from pyrmts_ops import in_fsck_slot
        app = self.app(monkeypatch)
        infra = (Path(__file__).parents[3] / 'infra' / 'aws_hccs.py').read_text()
        [(first, step)] = re.findall(r"'ctbk-avail-cascade-v6-tick': \('cron\((\d+)/(\d+) \* \* \* \? \*\)'", infra)
        hour = datetime(2026, 12, 24, 22, tzinfo=timezone.utc)
        ticks = [hour + timedelta(minutes=m, seconds=30) for m in range(int(first), 60, int(step))]
        assert [t.minute for t in ticks if in_fsck_slot(t, app.fsck_every, app.fsck_slot)] == [4]
