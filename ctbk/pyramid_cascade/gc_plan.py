"""Read-only min-cover GC plan (`ctbk gbfs gc plan`): what
`pyrmts_ops.gc_sweep` would delete now, computed by running that sweep
against snapshots — the registry rows and an R2 listing — whose deletes only
record. Nothing is written anywhere.

The GC's rule (`pyrmts_ops/gc.py`):

  eligible  = registered − expected min-cover of [genesis, now) − raw prefixes
  deletable = eligible ∧ period_end + grace ≤ now ∧ a same-tier registered row
              with a strictly larger shard_dur whose period contains it, and
              whose object HEADs
            ∨ eligible ∧ period_end > now ∧ written_at + grace ≤ now
              (a mid-period registration, deleted without a parent)

A sweep checks each row's parent against storage as it goes, so a parent
deleted earlier in the same sweep makes its children wait for the next one;
the plan repeats the sweep until one deletes nothing, and reports each
round. It then checks the property the rule is meant to keep, which the rule
itself only checks one parent at a time: every closed candidate's period is
covered by the union of the same tier's rows that stay registered and are on
R2 (`uncovered`).
"""
from __future__ import annotations

import bisect
import json
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pyrmts_ops.gc as _gc
from pyrmts import ExpectedShard, list_expected_shards, merge_lambda_shards, nominal_delta_ms, parse_pyramid_yaml, pyramid_from_config
from pyrmts_ops import gc_sweep
from pyrmts_ops.gc import GRACE_MS

from .gc import RAW_PREFIX

RECENT = timedelta(days=3)


@dataclass(frozen=True)
class Obj:
    size: int
    mtime: datetime | None = None


class SnapshotStorage:
    """`gc_sweep`'s storage over a LIST snapshot: `head` answers from it;
    `delete` only records the key, and hides it from later `head`s, as a real
    sweep's earlier deletes would."""

    def __init__(self, keys: Iterable[str]) -> None:
        self._live = set(keys)
        self.deleted: list[str] = []
        self.heads = 0

    def head(self, key: str) -> dict | None:
        self.heads += 1
        return {'key': key} if key in self._live else None

    def delete(self, key: str) -> None:
        self._live.discard(key)
        self.deleted.append(key)


class SnapshotRegistry:
    """`GcRegistry` over a rows snapshot, in its order; `delete_keys` only
    drops the rows from later `rows()` reads."""

    def __init__(self, rows: list[dict]) -> None:
        self._rows = {r['key']: r for r in rows}

    def rows(self, pyramid_name: str) -> list[dict]:
        return list(self._rows.values())

    def delete_keys(self, keys: list[str]) -> None:
        for k in keys:
            del self._rows[k]


class _TierIndex:
    """One tier's rows indexed for `covering_parent`: per shard_dur, periods
    sorted by start. `ok` is False if some rung's periods overlap."""

    def __init__(self, rows: list[dict]) -> None:
        self.rows = rows   # held, so the list's id isn't reused while cached
        by_dur: dict[str, list[tuple[int, int, int]]] = defaultdict(list)
        for pos, r in enumerate(rows):
            by_dur[r['shard_dur']].append((r['period_start'], r['period_end'], pos))
        self.ok = True
        self.rungs: list[tuple[int, list[int], list[tuple[int, int, int]]]] = []
        for dur, es in by_dur.items():
            es.sort()
            if any(es[i + 1][0] < es[i][1] for i in range(len(es) - 1)):
                self.ok = False
            self.rungs.append((nominal_delta_ms(dur), [e[0] for e in es], es))

    def parent(self, r: dict) -> dict | None:
        d = nominal_delta_ms(r['shard_dur'])
        best = None
        for dur_ms, starts, es in self.rungs:
            if dur_ms <= d:
                continue
            i = bisect.bisect_right(starts, r['period_start']) - 1
            if i >= 0 and es[i][1] >= r['period_end'] and (best is None or es[i][2] < best):
                best = es[i][2]
        return None if best is None else self.rows[best]


@contextmanager
def indexed_covering_parent() -> Iterator[None]:
    """Swap `pyrmts_ops.gc.covering_parent`, which scans the tier's rows on
    every call (quadratic: hours over a 90k-row backlog), for an indexed
    equivalent returning the same row: the first in list order with a
    strictly larger shard_dur whose period contains `r`'s. When a rung's
    periods don't overlap, only its last period starting at or before `r`'s
    can contain it; a tier with overlapping periods in some rung falls back
    to the scan."""
    orig = _gc.covering_parent
    cache: dict[int, _TierIndex] = {}

    def indexed(rows_of_tier: list[dict], r: dict) -> dict | None:
        idx = cache.get(id(rows_of_tier))
        if idx is None or idx.rows is not rows_of_tier:
            idx = cache[id(rows_of_tier)] = _TierIndex(rows_of_tier)
        return idx.parent(r) if idx.ok else orig(rows_of_tier, r)

    _gc.covering_parent = indexed
    try:
        yield
    finally:
        _gc.covering_parent = orig


def rest_rows(
    query: Callable[[str, list], list[dict]],
    pyramid: str,
    page: int = 5000,
) -> list[dict]:
    """A pyramid's `pyramid_shards` rows in primary-key order, `page` at a
    time (the same keyset pages as the worker's `gc_rows`). `query` runs one
    statement over D1 REST."""
    cols = 'tier, shard_dur, period_start, period_end, key, written_at'
    out: list[dict] = []
    after: list | None = None
    while True:
        if after is None:
            sql = f'SELECT {cols} FROM pyramid_shards WHERE pyramid = ? ORDER BY tier, shard_dur, period_start LIMIT ?'
            params: list = [pyramid, page]
        else:
            sql = (f'SELECT {cols} FROM pyramid_shards WHERE pyramid = ? AND (tier, shard_dur, period_start) > (?, ?, ?) '
                   'ORDER BY tier, shard_dur, period_start LIMIT ?')
            params = [pyramid, *after, page]
        rows = query(sql, params)
        out.extend(rows)
        if len(rows) < page:
            return out
        last = rows[-1]
        after = [last['tier'], last['shard_dur'], last['period_start']]


@dataclass
class Candidate:
    row: dict
    round: int
    future: bool
    size: int | None   # None: no R2 object

    @property
    def key(self) -> str:
        return self.row['key']


@dataclass
class GcPlan:
    pyramid_name: str
    prefix: str
    now: datetime
    rows: list[dict]
    objects: dict[str, Obj]
    expected: list[ExpectedShard]
    candidates: list[Candidate]
    rounds: list[dict]
    max_deletes: int | None = None
    # Closed candidates whose period the kept, on-R2 rows of their tier don't
    # fully cover: (candidate, uncovered [start, end) ms spans).
    uncovered: list[tuple[Candidate, list[tuple[int, int]]]] = field(default_factory=list)
    # Future-period candidates' spans up to `now` that no kept row covers.
    future_uncovered: list[tuple[Candidate, list[tuple[int, int]]]] = field(default_factory=list)

    @property
    def now_ms(self) -> int:
        return int(self.now.timestamp() * 1000)

    @property
    def candidate_keys(self) -> set[str]:
        return {c.key for c in self.candidates}

    @property
    def expected_keys(self) -> set[str]:
        return {e.key for e in self.expected}

    @property
    def kept(self) -> list[dict]:
        ck = self.candidate_keys
        return [r for r in self.rows if r['key'] not in ck]

    def missing_objects(self) -> list[dict]:
        """Registered rows with no R2 object."""
        return [r for r in self.rows if r['key'] not in self.objects]

    def unregistered(self) -> list[tuple[str, str]]:
        """R2 objects under the prefix with no registry row, each with its
        class: `expected` (in the expected cover: the api cron registers it
        on its next pass), `scaffold` (a `<tier>/<shard>/<period>.parquet`
        tile outside the cover), or `other` (any other key shape)."""
        registered = {r['key'] for r in self.rows}
        expected = self.expected_keys
        out = []
        for key in sorted(self.objects):
            if key in registered:
                continue
            parts = key[len(self.prefix):].split('/')
            if key in expected:
                cls = 'expected'
            elif len(parts) == 3 and parts[2].endswith('.parquet'):
                cls = 'scaffold'
            else:
                cls = 'other'
            out.append((key, cls))
        return out

    def expected_unregistered(self) -> list[ExpectedShard]:
        registered = {r['key'] for r in self.rows}
        return [e for e in self.expected if e.key not in registered]


def _merge(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for s, e in sorted(spans):
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def gaps(merged: list[tuple[int, int]], s: int, e: int) -> list[tuple[int, int]]:
    """The parts of [s, e) outside `merged` (sorted, disjoint spans)."""
    out: list[tuple[int, int]] = []
    i = max(bisect.bisect_right(merged, (s, float('inf'))) - 1, 0)
    cur = s
    while cur < e and i < len(merged):
        ms, me = merged[i]
        if me <= cur:
            i += 1
            continue
        if ms > cur:
            out.append((cur, min(ms, e)))
        cur = max(cur, me)
        i += 1
    if cur < e:
        out.append((cur, e))
    return out


def plan_gc(
    config_yaml: str,
    *,
    pyramid_name: str,
    genesis: datetime,
    rows: list[dict],
    objects: dict[str, Obj],
    now: datetime,
    raw_prefixes: tuple[str, ...] = (RAW_PREFIX,),
    grace_ms: int = GRACE_MS,
    max_deletes: int | None = None,
    max_rounds: int = 1000,
) -> GcPlan:
    """Sweep until one deletes nothing. `max_deletes`: each sweep's budget,
    as the tick Lambda's (`GC_MAX_DELETES`) or `gc run -n`; None: unbounded."""
    cfg = merge_lambda_shards(parse_pyramid_yaml(config_yaml))
    storage = SnapshotStorage(objects)
    pyramid = pyramid_from_config(cfg, storage)
    registry = SnapshotRegistry(rows)
    by_key = {r['key']: r for r in rows}
    now_ms = int(now.timestamp() * 1000)
    candidates: list[Candidate] = []
    rounds: list[dict] = []
    while len(rounds) < max_rounds:
        before = len(storage.deleted)
        heads = storage.heads
        with indexed_covering_parent():
            report = gc_sweep(
                pyramid,
                genesis=genesis,
                registry=registry,
                pyramid_name=pyramid_name,
                raw_prefixes=raw_prefixes,
                now=now,
                max_deletes=max_deletes,
                grace_ms=grace_ms,
            )
        new = storage.deleted[before:]
        rounds.append({
            'eligible': report.eligible, 'deleted': len(new), 'heads': storage.heads - heads,
            'skipped': dict(sorted(report.skipped.items())),
        })
        for key in new:
            r = by_key[key]
            o = objects.get(key)
            candidates.append(Candidate(row=r, round=len(rounds), future=r['period_end'] > now_ms, size=o.size if o else None))
        if not new:
            break
    plan = GcPlan(
        pyramid_name=pyramid_name,
        prefix=cfg.keyTemplate.split('{')[0],
        now=now,
        rows=rows,
        objects=objects,
        expected=list_expected_shards(pyramid, (genesis, now)),
        candidates=candidates,
        rounds=rounds,
        max_deletes=max_deletes,
    )
    covered: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for r in plan.kept:
        if r['key'] in objects:
            covered[r['tier']].append((r['period_start'], r['period_end']))
    merged = {tier: _merge(spans) for tier, spans in covered.items()}
    for c in candidates:
        r = c.row
        if c.future:
            g = gaps(merged.get(r['tier'], []), r['period_start'], min(r['period_end'], now_ms))
            if g:
                plan.future_uncovered.append((c, g))
        else:
            g = gaps(merged.get(r['tier'], []), r['period_start'], r['period_end'])
            if g:
                plan.uncovered.append((c, g))
    return plan


def rung_stats(plan: GcPlan) -> list[dict]:
    """Per (tier, shard_dur): registered rows, cover rows, candidates (+
    bytes), and rows kept outside the cover."""
    cand = plan.candidate_keys
    expected = plan.expected_keys
    stats: dict[tuple[str, str], Counter] = defaultdict(Counter)
    for r in plan.rows:
        s = stats[(r['tier'], r['shard_dur'])]
        o = plan.objects.get(r['key'])
        s['registered'] += 1
        s['registered_bytes'] += o.size if o else 0
        if r['key'] in cand:
            s['candidates'] += 1
            s['candidate_bytes'] += o.size if o else 0
        elif r['key'] in expected:
            s['cover'] += 1
        else:
            s['kept_other'] += 1
    return [{'tier': t, 'shard_dur': d, **{k: s[k] for k in ('registered', 'registered_bytes', 'cover', 'candidates', 'candidate_bytes', 'kept_other')}}
            for (t, d), s in stats.items()]


def save_snapshot(out: Path, rows: list[dict], objects: dict[str, Obj], now: datetime, notes: tuple[str, ...]) -> None:
    """The plan's inputs, so `load_snapshot` can replan without refetching."""
    out.mkdir(parents=True, exist_ok=True)
    (out / 'meta.json').write_text(json.dumps({'now': now.isoformat(), 'notes': list(notes)}, indent=2) + '\n')
    (out / 'rows.json').write_text(json.dumps(rows) + '\n')
    lines = [f'{k}\t{o.size}\t{o.mtime.isoformat() if o.mtime else "-"}' for k, o in sorted(objects.items())]
    (out / 'objects.tsv').write_text('\n'.join(lines) + '\n')


def load_snapshot(src: Path) -> tuple[list[dict], dict[str, Obj], datetime, tuple[str, ...]]:
    meta = json.loads((src / 'meta.json').read_text())
    rows = json.loads((src / 'rows.json').read_text())
    objects = {}
    for line in (src / 'objects.tsv').read_text().splitlines():
        key, size, mtime = line.split('\t')
        objects[key] = Obj(size=int(size), mtime=None if mtime == '-' else datetime.fromisoformat(mtime))
    return rows, objects, datetime.fromisoformat(meta['now']), tuple(meta['notes'])


def _iso(ms_: int) -> str:
    return datetime.fromtimestamp(ms_ / 1000, timezone.utc).strftime('%Y-%m-%dT%H:%MZ')


def _spans(spans: list[tuple[int, int]]) -> str:
    return ','.join(f'{_iso(s)}..{_iso(e)}' for s, e in spans)


def _gb(n: int) -> str:
    return f'{n / 1e9:.2f} GB'


def summarize(plan: GcPlan, *, ladder: list[tuple[str, list[str]]], recent: timedelta = RECENT) -> dict:
    """The plan's numbers, JSON-ready. `ladder`: `[(tier, [shard_dur, …])]`
    finest first, to order the per-rung rows."""
    order = {(t, d): (i, j) for i, (t, ds) in enumerate(ladder) for j, d in enumerate(ds)}
    rungs = sorted(rung_stats(plan), key=lambda s: order.get((s['tier'], s['shard_dur']), (len(order), 0)))
    tiers: dict[str, Counter] = {}
    for s in rungs:
        c = tiers.setdefault(s['tier'], Counter())
        for k, v in s.items():
            if k not in ('tier', 'shard_dur'):
                c[k] += v
    cands = plan.candidates
    recent_ms = plan.now_ms - int(recent.total_seconds() * 1000)
    by_day = Counter(_iso(c.row['period_end'])[:10] for c in cands if not c.future)
    unreg = plan.unregistered()
    unreg_classes: dict[str, Counter] = defaultdict(Counter)
    scaffold_rungs: dict[str, Counter] = defaultdict(Counter)
    for key, cls in unreg:
        size = plan.objects[key].size
        unreg_classes[cls]['n'] += 1
        unreg_classes[cls]['bytes'] += size
        if cls == 'scaffold':
            tier, dur, _ = key[len(plan.prefix):].split('/')
            scaffold_rungs[f'{tier}/{dur}']['n'] += 1
            scaffold_rungs[f'{tier}/{dur}']['bytes'] += size
    cand_keys = plan.candidate_keys
    expected = plan.expected_keys
    missing = plan.missing_objects()
    exp_unreg = plan.expected_unregistered()
    return {
        'pyramid': plan.pyramid_name,
        'now': plan.now.strftime('%Y-%m-%dT%H:%M:%SZ'),
        'registered': len(plan.rows),
        'objects': {'n': len(plan.objects), 'bytes': sum(o.size for o in plan.objects.values())},
        'expected_cover': len(plan.expected),
        'max_deletes': plan.max_deletes,
        'rounds': plan.rounds,
        'candidates': {
            'n': len(cands),
            'bytes': sum(c.size or 0 for c in cands),
            'future': len([c for c in cands if c.future]),
            'no_object': len([c for c in cands if c.size is None]),
            'recent': len([c for c in cands if not c.future and c.row['period_end'] > recent_ms]),
            'by_period_end_day': dict(sorted(by_day.items())),
        },
        'kept': {
            'n': len(plan.rows) - len(cands),
            'cover': len([r for r in plan.rows if r['key'] in expected]),
            'bytes': sum(plan.objects[r['key']].size for r in plan.kept if r['key'] in plan.objects),
        },
        'tiers': {t: dict(c) for t, c in tiers.items()},
        'rungs': rungs,
        'uncovered': len(plan.uncovered),
        'future_uncovered': len(plan.future_uncovered),
        'missing_objects': {
            'candidates': len([r for r in missing if r['key'] in cand_keys]),
            'cover': len([r for r in missing if r['key'] in expected]),
            'kept_other': len([r for r in missing if r['key'] not in cand_keys and r['key'] not in expected]),
        },
        'expected_unregistered': {
            'n': len(exp_unreg),
            'on_r2': len([e for e in exp_unreg if e.key in plan.objects]),
        },
        'unregistered': {cls: dict(c) for cls, c in sorted(unreg_classes.items())},
        'scaffold_rungs': {k: dict(v) for k, v in sorted(scaffold_rungs.items(), key=lambda kv: -kv[1]['n'])},
    }


def write_plan(plan: GcPlan, summary: dict, out: Path, notes: tuple[str, ...] = ()) -> None:
    """`summary.json`, `summary.txt` and the key lists, under `out`."""
    out.mkdir(parents=True, exist_ok=True)
    (out / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    lines = ['key\ttier\tshard_dur\tperiod_start\tperiod_end\tbytes\tkind\tround']
    for c in plan.candidates:
        r = c.row
        lines.append('\t'.join([
            c.key, r['tier'], r['shard_dur'], _iso(r['period_start']), _iso(r['period_end']),
            '-' if c.size is None else str(c.size), 'future' if c.future else 'superseded', str(c.round),
        ]))
    (out / 'candidates.tsv').write_text('\n'.join(lines) + '\n')
    expected = plan.expected_keys
    lines = ['key\ttier\tshard_dur\tperiod_start\tperiod_end\tbytes\tcover']
    for r in plan.kept:
        o = plan.objects.get(r['key'])
        lines.append('\t'.join([
            r['key'], r['tier'], r['shard_dur'], _iso(r['period_start']), _iso(r['period_end']),
            '-' if o is None else str(o.size), 'y' if r['key'] in expected else 'n',
        ]))
    (out / 'kept.tsv').write_text('\n'.join(lines) + '\n')
    lines = ['key\tclass\tbytes\tuploaded']
    for key, cls in plan.unregistered():
        o = plan.objects[key]
        lines.append(f'{key}\t{cls}\t{o.size}\t{o.mtime.strftime("%Y-%m-%dT%H:%M:%SZ") if o.mtime else "-"}')
    (out / 'unregistered.tsv').write_text('\n'.join(lines) + '\n')
    cand_keys = plan.candidate_keys
    lines = ['key\ttier\tshard_dur\tperiod_start\tperiod_end\tfate']
    for r in plan.missing_objects():
        fate = 'candidate' if r['key'] in cand_keys else 'cover' if r['key'] in expected else 'kept'
        lines.append(f'{r["key"]}\t{r["tier"]}\t{r["shard_dur"]}\t{_iso(r["period_start"])}\t{_iso(r["period_end"])}\t{fate}')
    (out / 'missing-objects.tsv').write_text('\n'.join(lines) + '\n')
    lines = ['key\tkind\tuncovered']
    for kind, items in (('superseded', plan.uncovered), ('future', plan.future_uncovered)):
        for c, g in items:
            lines.append(f'{c.key}\t{kind}\t{_spans(g)}')
    (out / 'uncovered.tsv').write_text('\n'.join(lines) + '\n')
    lines = ['key\tperiod_end\ton_r2']
    for e in plan.expected_unregistered():
        lines.append(f'{e.key}\t{e.period_end.strftime("%Y-%m-%dT%H:%MZ")}\t{"y" if e.key in plan.objects else "n"}')
    (out / 'expected-unregistered.tsv').write_text('\n'.join(lines) + '\n')
    (out / 'summary.txt').write_text(summary_text(summary, notes))


def summary_text(s: dict, notes: tuple[str, ...] = ()) -> str:
    c = s['candidates']
    k = s['kept']
    budget = '' if s['max_deletes'] is None else f', {s["max_deletes"]:,} deletions each'
    out = [
        f'GC plan: {s["pyramid"]} as of {s["now"]}',
        *notes,
        f'registered rows: {s["registered"]:,}; expected cover: {s["expected_cover"]:,} tiles; '
        f'R2 objects under the prefix: {s["objects"]["n"]:,} ({_gb(s["objects"]["bytes"])})',
        '',
        f'Sweeps to a fixpoint{budget} (eligible / deleted / R2 HEADs / skipped):',
        *[f'  {i}: {r["eligible"]:,} / {r["deleted"]:,} / {r["heads"]:,} / {r["skipped"]}' for i, r in enumerate(s['rounds'], 1)],
        '',
        f'Candidates: {c["n"]:,} rows, {_gb(c["bytes"])}; {c["future"]} future-period, '
        f'{c["no_object"]} without an R2 object, {c["recent"]:,} closed in the last 3 days',
        f'Kept: {k["n"]:,} rows ({k["cover"]:,} in the expected cover), {_gb(k["bytes"])}',
        '',
        f'{"tier":>4} {"shard_dur":>9} {"registered":>10} {"cover":>6} {"cand":>7} {"cand bytes":>12} {"kept other":>10}',
    ]
    for r in s['rungs']:
        out.append(f'{r["tier"]:>4} {r["shard_dur"]:>9} {r["registered"]:>10,} {r["cover"]:>6,} {r["candidates"]:>7,} '
                   f'{r["candidate_bytes"]:>12,} {r["kept_other"]:>10,}')
    out += ['', f'{"tier":>4} {"registered":>10} {"cover":>6} {"cand":>7} {"cand bytes":>14} {"kept other":>10}']
    for t, r in s['tiers'].items():
        out.append(f'{t:>4} {r["registered"]:>10,} {r["cover"]:>6,} {r["candidates"]:>7,} {r["candidate_bytes"]:>14,} {r["kept_other"]:>10,}')
    m = s['missing_objects']
    eu = s['expected_unregistered']
    out += [
        '',
        'Checks:',
        f'  closed candidates whose period the kept, on-R2 rows of their tier do not cover: {s["uncovered"]}',
        f'  future-period candidates with an uncovered span before now: {s["future_uncovered"]}',
        f'  registered rows without an R2 object: {m["candidates"]} candidates, {m["cover"]} cover, {m["kept_other"]} other kept',
        f'  expected-cover tiles without a registry row: {eu["n"]} ({eu["on_r2"]} on R2)',
        '',
        'R2 objects without a registry row (not GC candidates: the GC only sees registered rows):',
        *[f'  {cls}: {v["n"]:,} objects, {_gb(v["bytes"])}' for cls, v in s['unregistered'].items()],
        '  scaffold by rung (top 15):',
        *[f'    {rung}: {v["n"]:,} objects, {_gb(v["bytes"])}' for rung, v in list(s['scaffold_rungs'].items())[:15]],
        '',
        'Closed candidates by period end (last 14 days):',
        *[f'  {day}: {n:,}' for day, n in list(c['by_period_end_day'].items())[-14:]],
    ]
    return '\n'.join(out) + '\n'
