"""Tests for the frozen ragged station-cell vocabulary
(`specs/done/drop-luc-station-keys.md`): descent rule, ancestor-closed
chains, and the config `chains: vocab` requirement.
"""
from __future__ import annotations

from pathlib import Path

import pytest
import s2cell

from ctbk.pyramid_cascade.lambda_exec import check_chains
from ctbk.pyramid_cascade.vocab import BASE_LEVEL, MAX_LEVEL, build_vocab, station_chain

# Five co-located stations (share every cell down to the L20 cap —
# always > T=4, so descent runs the full depth) + one isolated station
# (its L10 cell holds 1 ≤ T → terminal immediately).
NEAR = (40.7192, -74.0432)
FAR = (40.65, -73.95)
STATIONS = {f'N{i}': NEAR for i in range(5)} | {'F': FAR}

NEAR_TOKENS = [s2cell.lat_lon_to_token(*NEAR, lvl) for lvl in range(BASE_LEVEL, MAX_LEVEL + 1)]
FAR_L10 = s2cell.lat_lon_to_token(*FAR, BASE_LEVEL)


class TestBuildVocab:
    def test_descent_rule(self):
        assert build_vocab(STATIONS, t=4) == set(NEAR_TOKENS) | {FAR_L10}

    def test_higher_threshold_stops_at_base(self):
        assert build_vocab(STATIONS, t=5) == {NEAR_TOKENS[0], FAR_L10}


class TestStationChain:
    def test_dense_station_full_depth(self):
        vocab = build_vocab(STATIONS, t=4)
        assert station_chain(*NEAR, 'N0', vocab) == NEAR_TOKENS + ['s:N0']

    def test_isolated_station_base_only(self):
        vocab = build_vocab(STATIONS, t=4)
        assert station_chain(*FAR, 'F', vocab) == [FAR_L10, 's:F']

    def test_new_area_station_gets_identity_row_only(self):
        """A station in a region with NO vocab cells (frozen vocab
        predates it) still gets its `s:` row — station pages work
        immediately; cells appear at the next vocabulary extension."""
        vocab = build_vocab(STATIONS, t=4)
        assert station_chain(51.5, -0.1, 'LDN1', vocab) == ['s:LDN1']


CONFIG_DIR = Path(__file__).parents[3] / 'configs' / 'pyramids'


class TestCheckChains:
    def test_vocab_accepted(self):
        assert check_chains('chains: vocab\ntiers: []\n') is None

    @pytest.mark.parametrize('config', ['avail-v6', 'smg-v1'])
    def test_station_keyed_configs_declare_vocab(self, config: str):
        """The tick Lambda's config (and smg's, same chains) must pass,
        or every raw hole fill raises."""
        assert check_chains((CONFIG_DIR / f'{config}.yaml').read_text()) is None

    @pytest.mark.parametrize('yaml_text,mode', [
        ('tiers: []\n', 'None'),
        ('chains: luc\ntiers: []\n', 'luc'),
    ])
    def test_other_chains_rejected(self, yaml_text: str, mode: str):
        with pytest.raises(ValueError) as exc:
            check_chains(yaml_text)
        assert str(exc.value) == f'config declares `chains: {mode}`; only `chains: vocab` is supported'
