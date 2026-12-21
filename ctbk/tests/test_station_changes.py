"""`station_changes`: dated station events from daily GBFS `station_information` snapshots, and their Slack notice."""
import json

import pytest

from ctbk.station_changes import Tracker, dumps, new_events, notice

DATES = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-20']

# short_name: (uuid, lat, docks, {snapshot index: name}) — every station sits at lng -74.0
STATIONS = {
    '100.01': ('uA', 40.7000, 20, dict.fromkeys(range(5), 'A St & 1 Ave')),                    # always there
    '200.01': ('uB', 40.7100, 15, dict.fromkeys([0, 1, 2], 'B St & 2 Ave')),                   # closes 11-04 …
    '200.05': ('uC', 40.7105, 30, dict.fromkeys([3, 4], 'B St & 3 Ave')),                      # … opens 56 m away: moved
    '300.01': ('u3', 40.7200, 10, dict.fromkeys([0, 1], 'C St & 1 Ave')),                      # same UUID under …
    '300.02': ('u3', 40.7203, 12, dict.fromkeys([2, 3, 4], 'C St & 1 Ave')),                   # … a new short_name
    '400.01': ('uF', 40.7300, 25, dict.fromkeys([0, 2, 3, 4], 'D St & 1 Ave')),                # 1-snapshot blip
    '500.01': ('uG', 40.7400, 18, dict.fromkeys([0, 3, 4], 'E St & 1 Ave')),                   # gone 2 snapshots
    '600.01': ('uH', 40.8000, 40, {4: 'F St & 1 Ave'}),                                         # new, nothing near
    '700.01': ('uI', 40.7500, 22, {0: 'Elm St & 1 Ave', 1: 'Elm St &  1 Ave', 2: 'Elm St & First Ave', 3: 'ELM ST & FIRST AVE', 4: 'Elm St & First Ave'}),
    '800.01': ('uJ', 40.7600, 16, dict.fromkeys([0, 1, 2], 'G St & 1 Ave')),                   # closes, nothing near
    '900.01': ('uK', 40.7700, 14, {0: 'H St & 1 Ave'}),                                         # closes 11-02; …
    '900.02': ('uL', 40.7702, 14, {4: 'H St & 2 Ave'}),                                         # … 22 m, but 18 days on
    '950.01': ('uM', 40.7800, 11, dict.fromkeys([0, 1, 2, 3], 'J St & 1 Ave')),                # absent only from the last
}


def tracker() -> Tracker:
    t = Tracker()
    for i, d in enumerate(DATES):
        t.add(d, [
            {'short_name': sn, 'station_id': uid, 'name': names[i], 'lat': lat, 'lon': -74.0, 'capacity': docks}
            for sn, (uid, lat, docks, names) in STATIONS.items() if i in names
        ])
    return t


def st(sn: str, name: str | None = None) -> dict:
    uid, lat, docks, names = STATIONS[sn]
    return {'id': sn, 'name': name or names[max(names)], 'lat': lat, 'lng': -74.0, 'docks': docks}


def test_events():
    assert tracker().events() == [
        {'date': '2026-11-20', 'kind': 'opened', **st('600.01')},
        {'date': '2026-11-20', 'kind': 'opened', **st('900.02')},
        {'date': '2026-11-04', 'kind': 'moved', **st('200.05'), 'from': {**st('200.01'), 'closed': '2026-11-04'}, 'm': 56},
        {'date': '2026-11-04', 'kind': 'reopened', **st('500.01'), 'closed': '2026-11-02'},
        {'date': '2026-11-04', 'kind': 'closed', **st('800.01')},
        {'date': '2026-11-03', 'kind': 'renumbered', **st('300.02'), 'from': {**st('300.01'), 'closed': '2026-11-03'}, 'm': 33},
        {'date': '2026-11-03', 'kind': 'renamed', **st('700.01'), 'from': {'name': 'Elm St &  1 Ave'}},
        {'date': '2026-11-02', 'kind': 'closed', **st('500.01')},
        {'date': '2026-11-02', 'kind': 'closed', **st('900.01')},
    ]


def test_report_round_trips_through_dumps():
    report = tracker().report()
    assert (report['first'], report['through'], len(report['events'])) == ('2026-11-01', '2026-11-20', 9)
    text = dumps(report)
    assert json.loads(text) == report
    assert len(text.splitlines()) == 2 + len(report['events'])


def test_out_of_order_snapshot_raises():
    t = Tracker()
    t.add('2026-11-02', [])
    with pytest.raises(ValueError, match='out of order'):
        t.add('2026-11-01', [])


def test_new_events():
    cur = tracker().report()
    prev = {**cur, 'events': cur['events'][2:]}
    assert new_events(prev, cur) == cur['events'][:2]
    assert new_events(cur, cur) == []
    assert new_events(None, cur) == []


def test_notice():
    events = tracker().events()
    head, reply = notice(events[:6])
    assert head == (
        ':round_pushpin: *Station changes* — 1 moved, 1 renumbered, 2 opened, 1 reopened, 1 closed'
        ' · <https://ctbk.dev/changes#2026-11|ctbk.dev/changes>'
    )
    assert reply.split('\n') == [
        '• Nov 20 · *opened* <https://ctbk.dev/s/600.01|F St &amp; 1 Ave> (600.01), 40 docks',
        '• Nov 20 · *opened* <https://ctbk.dev/s/900.02|H St &amp; 2 Ave> (900.02), 14 docks',
        '• Nov 4 · *moved* 56 m: <https://ctbk.dev/s/200.01|B St &amp; 2 Ave> (200.01)'
        ' → <https://ctbk.dev/s/200.05|B St &amp; 3 Ave> (200.05), 30 docks',
        '• Nov 4 · *reopened* <https://ctbk.dev/s/500.01|E St &amp; 1 Ave> (500.01), 18 docks',
        '• Nov 4 · *closed* <https://ctbk.dev/s/800.01|G St &amp; 1 Ave> (800.01)',
        '• Nov 3 · *renumbered* 33 m: <https://ctbk.dev/s/300.01|C St &amp; 1 Ave> (300.01)'
        ' → <https://ctbk.dev/s/300.02|C St &amp; 1 Ave> (300.02), 12 docks',
        '_A moved station keeps its own ride history unless harmonize joins it (similar name, ≤100 m)'
        ' or `s3/ctbk/stations/station-merge-decisions.yaml` says `merge`._',
    ]
    assert notice([]) is None


def test_notice_caps_the_reply(monkeypatch):
    monkeypatch.setattr('ctbk.station_changes.REPLY_MAX', 2)
    head, reply = notice([e for e in tracker().events() if e['kind'] == 'closed'])
    assert head == ':round_pushpin: *Station changes* — 3 closed · <https://ctbk.dev/changes#2026-11|ctbk.dev/changes>'
    assert reply.split('\n') == [
        '• Nov 4 · *closed* <https://ctbk.dev/s/800.01|G St &amp; 1 Ave> (800.01)',
        '• Nov 2 · *closed* <https://ctbk.dev/s/500.01|E St &amp; 1 Ave> (500.01)',
        '… and 1 more on <https://ctbk.dev/changes#2026-11|ctbk.dev/changes>',
    ]
