"""Station changes in Citi Bike's daily GBFS feed: `station-changes.json` (ctbk.dev/changes) and its Slack notice.

`station-luc-build` reads every `gbfs/info/<date>.json` snapshot since the WAL period start; a `Tracker` fed those
snapshots in date order derives dated events:

  opened      a short_name first seen after the first snapshot
  closed      a short_name gone from the feed for `GAP` or more consecutive snapshots (dated its first absent day)
  reopened    a closed short_name back in the feed
  renumbered  a closing and an opening carrying the same GBFS `station_id`: one station under a new short_name
  moved       a closing and an opening within `NEAR_M` and `NEAR_DAYS` of each other: likely one station relocated
  renamed     a short_name whose name changed (beyond case and spacing)

GBFS never changed a short_name's coordinates over 2026-04-06..12-21, so a relocation shows up as a closing plus an
opening, which `renumbered` / `moved` pair back up. Feed blips are rare (one 1-snapshot absence in 260 days).
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date as Date

from ctbk.stations.harmonize import haversine

LOCAL_PATH = 'www/public/assets/station-changes.json'
SITE = 'https://ctbk.dev'
MERGE_DECISIONS = 's3/ctbk/stations/station-merge-decisions.yaml'

GAP = 2          # snapshots a short_name must be absent for to count as closed
NEAR_M = 250     # max distance between a closing and an opening paired as a move
NEAR_DAYS = 7    # max days between them
REPLY_MAX = 40   # event lines in the Slack thread reply

KINDS = ('moved', 'renumbered', 'opened', 'reopened', 'closed', 'renamed')


def norm(name: str) -> str:
    return ' '.join(name.split()).casefold()


@dataclass
class Station:
    id: str
    uuid: str
    name: str
    lat: float
    lng: float
    docks: int | None
    first_uuid: str
    runs: list[list[int]]  # [first, last] snapshot indices present; absences shorter than GAP merged
    renames: list[tuple[int, str]] = field(default_factory=list)  # (snapshot index, previous name)

    def info(self) -> dict:
        return {'id': self.id, 'name': self.name, 'lat': self.lat, 'lng': self.lng, 'docks': self.docks}


class Tracker:
    """Accumulates GBFS `station_information` snapshots (in date order) into per-station presence runs."""

    def __init__(self) -> None:
        self.dates: list[str] = []
        self.stations: dict[str, Station] = {}

    def add(self, date: str, rows: list[dict]) -> None:
        if self.dates and date <= self.dates[-1]:
            raise ValueError(f"snapshots out of order: {date} after {self.dates[-1]}")
        i = len(self.dates)
        self.dates.append(date)
        for s in rows:
            sn, uid, lat, lng = s.get('short_name'), s.get('station_id'), s.get('lat'), s.get('lon')
            if sn is None or uid is None or lat is None or lng is None:
                continue
            name = s.get('name') or sn
            st = self.stations.get(sn)
            if st is None:
                self.stations[sn] = Station(sn, uid, name, float(lat), float(lng), s.get('capacity'), uid, [[i, i]])
                continue
            if norm(name) != norm(st.name):
                st.renames.append((i, st.name))
            st.uuid, st.name, st.lat, st.lng, st.docks = uid, name, float(lat), float(lng), s.get('capacity')
            run = st.runs[-1]
            if i - run[1] - 1 < GAP:
                run[1] = i
            else:
                st.runs.append([i, i])

    def days(self, a: int, b: int) -> int:
        return (Date.fromisoformat(self.dates[b]) - Date.fromisoformat(self.dates[a])).days

    def events(self) -> list[dict]:
        if not self.dates:
            return []
        last = len(self.dates) - 1
        out: list[dict] = []
        opens: list[tuple[int, Station]] = []   # first appearances after the first snapshot
        closes: list[tuple[int, Station]] = []  # final closures (the short_name hasn't come back)
        for st in self.stations.values():
            for k, (a, b) in enumerate(st.runs):
                final = k == len(st.runs) - 1
                if k > 0:
                    out.append({'date': self.dates[a], 'kind': 'reopened', **st.info(), 'closed': self.dates[st.runs[k - 1][1] + 1]})
                elif a > 0:
                    opens.append((a, st))
                if not final:
                    out.append({'date': self.dates[b + 1], 'kind': 'closed', **st.info()})
                elif last - b >= GAP:
                    closes.append((b + 1, st))
            for i, prev in st.renames:
                out.append({'date': self.dates[i], 'kind': 'renamed', **st.info(), 'from': {'name': prev}})

        def pair(kind: str, ok) -> None:
            cands = []
            for ci, (c, old) in enumerate(closes):
                for oi, (o, new) in enumerate(opens):
                    if old is not new and ok(old, new, c, o):
                        m = haversine(old.lat, old.lng, new.lat, new.lng)
                        cands.append((abs(self.days(c, o)), m, ci, oi))
            used_c, used_o = set(), set()
            for _, m, ci, oi in sorted(cands):
                if ci in used_c or oi in used_o:
                    continue
                used_c.add(ci)
                used_o.add(oi)
                (c, old), (o, new) = closes[ci], opens[oi]
                out.append({
                    'date': self.dates[o], 'kind': kind, **new.info(),
                    'from': {**old.info(), 'closed': self.dates[c]}, 'm': round(m),
                })
            closes[:] = [x for ci, x in enumerate(closes) if ci not in used_c]
            opens[:] = [x for oi, x in enumerate(opens) if oi not in used_o]

        pair('renumbered', lambda old, new, c, o: old.uuid == new.first_uuid)
        pair('moved', lambda old, new, c, o: (
            abs(self.days(c, o)) <= NEAR_DAYS and haversine(old.lat, old.lng, new.lat, new.lng) <= NEAR_M
        ))
        out += [{'date': self.dates[o], 'kind': 'opened', **st.info()} for o, st in opens]
        out += [{'date': self.dates[c], 'kind': 'closed', **st.info()} for c, st in closes]
        out.sort(key=lambda e: (KINDS.index(e['kind']), e['id']))
        out.sort(key=lambda e: e['date'], reverse=True)
        return out

    def report(self) -> dict:
        return {'first': self.dates[0], 'through': self.dates[-1], 'events': self.events()}


def dumps(report: dict) -> str:
    """One event per line, so a month's update is a readable diff."""
    events = ',\n'.join(json.dumps(e, separators=(',', ':')) for e in report['events'])
    return f'{{"first":"{report["first"]}","through":"{report["through"]}","events":[\n{events}\n]}}\n'


def key(e: dict) -> tuple[str, str, str]:
    return e['kind'], e['id'], e['date']


def new_events(prev: dict | None, cur: dict) -> list[dict]:
    """Events in `cur` that `prev` (the last committed report) didn't have; none on a first build."""
    if prev is None:
        return []
    seen = {key(e) for e in prev['events']}
    return [e for e in cur['events'] if key(e) not in seen]


def esc(s: str) -> str:
    return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def link(st: dict) -> str:
    return f"<{SITE}/s/{st['id']}|{esc(st['name'])}> ({st['id']})"


def day(d: str) -> str:
    dt = Date.fromisoformat(d)
    return f'{dt:%b} {dt.day}'


def docks(e: dict) -> str:
    return '' if e.get('docks') is None else f", {e['docks']} docks"


def line(e: dict) -> str:
    k = e['kind']
    if k in ('moved', 'renumbered'):
        return f"{day(e['date'])} · *{k}* {e['m']} m: {link(e['from'])} → {link(e)}{docks(e)}"
    if k == 'renamed':
        return f"{day(e['date'])} · *renamed* {esc(e['from']['name'])} → {link(e)}"
    if k == 'closed':
        return f"{day(e['date'])} · *closed* {link(e)}"
    return f"{day(e['date'])} · *{k}* {link(e)}{docks(e)}"


def notice(events: list[dict]) -> tuple[str, str] | None:
    """The Slack notice for `events` (newest first): a summary line, and the full list for its thread."""
    if not events:
        return None
    counts = {k: sum(e['kind'] == k for e in events) for k in KINDS}
    summary = ', '.join(f'{n} {k}' for k, n in counts.items() if n)
    page = f"{SITE}/changes#{events[0]['date'][:7]}"
    head = f':round_pushpin: *Station changes* — {summary} · <{page}|ctbk.dev/changes>'
    lines = [f'• {line(e)}' for e in events[:REPLY_MAX]]
    if len(events) > REPLY_MAX:
        lines.append(f'… and {len(events) - REPLY_MAX} more on <{page}|ctbk.dev/changes>')
    if counts['moved']:
        lines.append(
            f'_A moved station keeps its own ride history unless harmonize joins it (similar name, ≤100 m) '
            f'or `{MERGE_DECISIONS}` says `merge`._'
        )
    return head, '\n'.join(lines)
