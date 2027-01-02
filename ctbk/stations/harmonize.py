#!/usr/bin/env python
"""Station harmonization: build a global station history with day-level granularity.

Maps all historical Citi Bike station IDs to canonical current IDs via union-find
on station name/location similarity, then extracts day-level spans from consolidated
parquets.

Outputs:
- station-history.parquet: one row per station "span" (id0, id, name, lat, lng, first, last)
- station-id-map.json: {historical_id: canonical_id}
- station-mappings.yaml: human-readable station history (comment-preserving via ruamel.yaml)
"""
import os
import json
import re
from collections import defaultdict
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from math import radians, sin, cos, sqrt, atan2
from os.path import dirname, exists, join
from pathlib import Path
from concurrent.futures import ProcessPoolExecutor
from time import time
from typing import Callable

import click
import numpy as np
import pandas as pd
from click import option
from pandas import DataFrame
from utz import err

from ctbk.cli.base import ctbk, StableCommandOrder
from ctbk.paths import S3
from ctbk.util.constants import BKT

DIR = f'{BKT}/stations'
META_HIST_DIR = f'{BKT}/stations/meta_hists'

# Abbreviation normalization map: full → abbreviated
ABBREVS = {
    'Street': 'St',
    'Avenue': 'Ave',
    'North': 'N',
    'South': 'S',
    'East': 'E',
    'West': 'W',
    'Place': 'Pl',
    'Boulevard': 'Blvd',
    'Parkway': 'Pkwy',
    'Road': 'Rd',
    'Drive': 'Dr',
    'Court': 'Ct',
    'Lane': 'Ln',
    'Square': 'Sq',
    'Terrace': 'Ter',
}

# Compile regex for each abbreviation (match as whole words)
_ABBREV_PATTERNS = [
    (re.compile(rf'\b{re.escape(full)}\b'), abbr)
    for full, abbr in ABBREVS.items()
]

JUNK_PATTERNS = re.compile(
    r"Don't Use|Depot|Tech Shop|NYCBS|SYS\d|Charging|TEMP|test|Lab - NYC",
    re.IGNORECASE,
)


def normalize_name(name: str) -> str:
    """Normalize a station name for comparison.

    Collapses whitespace, strips, and normalizes common abbreviations.
    """
    if not isinstance(name, str):
        return ''
    # Collapse various whitespace chars
    name = re.sub(r'[\t\xa0\s]+', ' ', name).strip()
    # Normalize abbreviations (full → short)
    for pattern, abbr in _ABBREV_PATTERNS:
        name = pattern.sub(abbr, name)
    return name


def is_junk(name: str) -> bool:
    """Check if a station name is a junk/test/depot station."""
    if not isinstance(name, str) or not name.strip():
        return True
    return bool(JUNK_PATTERNS.search(name))


_NUMBERS_RE = re.compile(r'\d+')


def extract_numbers(name: str) -> list[str]:
    """Extract all numeric tokens from a station name."""
    return _NUMBERS_RE.findall(name)


def names_differ_only_by_number(name_a: str, name_b: str) -> bool:
    """Check if two names differ only in their numeric components.

    E.g. "W 63 St & Broadway" vs "W 67 St & Broadway" → True (different numbers).
    "E 17 St & Broadway" vs "E 17 St & Broadway" → False (identical).
    "Allen St & Hester St" vs "Allen St and Hester St" → False (non-numeric diff).
    """
    nums_a = extract_numbers(name_a)
    nums_b = extract_numbers(name_b)
    if nums_a == nums_b:
        return False  # same numbers (or both have none)
    # Strip all numbers and compare the "template"
    template_a = _NUMBERS_RE.sub('#', name_a)
    template_b = _NUMBERS_RE.sub('#', name_b)
    return template_a == template_b


def haversine(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Haversine distance in meters between two lat/lng points."""
    R = 6371000  # Earth radius in meters
    lat1, lng1, lat2, lng2 = map(radians, [lat1, lng1, lat2, lng2])
    dlat = lat2 - lat1
    dlng = lng2 - lng1
    a = sin(dlat / 2) ** 2 + cos(lat1) * cos(lat2) * sin(dlng / 2) ** 2
    return R * 2 * atan2(sqrt(a), sqrt(1 - a))


@dataclass
class UnionFind:
    parent: dict[str, str] = field(default_factory=dict)

    def find(self, x: str) -> str:
        if x not in self.parent:
            self.parent[x] = x
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]  # path compression
            x = self.parent[x]
        return x

    def union(self, x: str, y: str):
        rx, ry = self.find(x), self.find(y)
        if rx != ry:
            self.parent[rx] = ry


def load_meta_hists(root: str) -> tuple[DataFrame, DataFrame]:
    """Load all in_* and il_* meta_hist parquets.

    Returns:
        (df_in, df_il) where:
        - df_in has columns: ym, id, name, count
        - df_il has columns: ym, id, lat, lng, count
    """
    meta_hist_dir = join(root, META_HIST_DIR)
    in_path = Path(meta_hist_dir)
    in_files = sorted(in_path.glob('in_*.parquet'))
    il_files = sorted(in_path.glob('il_*.parquet'))

    if not in_files:
        raise click.ClickException(f"No in_*.parquet files found in {meta_hist_dir}")

    in_dfs = []
    for f in in_files:
        ym = f.stem.replace('in_', '')
        df = pd.read_parquet(f)
        df['ym'] = ym
        df['id'] = df['id'].astype(str)
        in_dfs.append(df)
    df_in = pd.concat(in_dfs, ignore_index=True)

    il_dfs = []
    for f in il_files:
        ym = f.stem.replace('il_', '')
        df = pd.read_parquet(f)
        df['ym'] = ym
        df['id'] = df['id'].astype(str)
        il_dfs.append(df)
    df_il = pd.concat(il_dfs, ignore_index=True) if il_dfs else pd.DataFrame(columns=['id', 'lat', 'lng', 'count', 'ym'])

    return df_in, df_il


def build_id_summaries(
    df_in: DataFrame,
    df_il: DataFrame,
) -> DataFrame:
    """Build per-ID summary: primary name (by count), all names, weighted-avg lat/lng, first/last YM."""
    # Primary name per ID (mode by total count)
    name_counts = df_in.groupby(['id', 'name'])['count'].sum().reset_index()
    idx = name_counts.groupby('id')['count'].idxmax()
    primary_names = name_counts.loc[idx].set_index('id')['name'].rename('primary_name')

    # All names per ID
    all_names = name_counts.groupby('id').apply(
        lambda g: list(g.sort_values('count', ascending=False)['name']),
        include_groups=False,
    ).rename('all_names')

    # First/last YM per ID
    ym_range = df_in.groupby('id')['ym'].agg(['min', 'max']).rename(columns={'min': 'first_ym', 'max': 'last_ym'})

    # Total count per ID
    total_count = df_in.groupby('id')['count'].sum().rename('total_count')

    # Weighted-avg lat/lng per ID (from il_ data)
    if not df_il.empty:
        def wavg_ll(g):
            w = g['count'].values
            total = w.sum()
            if total == 0:
                return pd.Series({'lat': np.nan, 'lng': np.nan})
            return pd.Series({
                'lat': np.average(g['lat'].values, weights=w),
                'lng': np.average(g['lng'].values, weights=w),
            })
        lls = df_il.groupby('id').apply(wavg_ll, include_groups=False)
    else:
        lls = pd.DataFrame(columns=['lat', 'lng'])
        lls.index.name = 'id'

    summary = pd.concat([primary_names, all_names, ym_range, total_count, lls], axis=1)
    summary.index.name = 'id'
    return summary


# Co-activity guard: two station ids that are BOTH substantially active in the
# same month are distinct physical stations (a renumbering is a hand-off, not a
# concurrency), so they must never be union-merged — however similar their names
# or close their coords. Empirically the separation is stark: true renumbers
# share 0 substantially-active months; false merges share 30-80. `MIN_RIDES`
# ignores metadata-only presence (a station can appear with ~0 rides); allowing
# 1 shared month tolerates a messy transition. See `specs/station-id-coactivity.md`.
CO_ACTIVE_MIN_RIDES = 50
CO_ACTIVE_MAX_MONTHS = 1
# Same normalized name within this distance = one dock (an extra dock bank, or
# a relocation hand-off), whose overlapping months aren't a concurrency.
SAME_DOCK_M = 30


def _active_months(ids: list[str], monthly: dict[str, dict[str, int]]) -> set[str]:
    """Months in which ANY of `ids` had >= CO_ACTIVE_MIN_RIDES rides."""
    return {
        ym
        for sid in ids
        for ym, c in monthly.get(sid, {}).items()
        if c >= CO_ACTIVE_MIN_RIDES
    }


def _co_active(
    ids_a: list[str],
    ids_b: list[str],
    monthly: dict[str, dict[str, int]],
    same_dock: Callable[[str, str], bool] | None = None,
) -> set[str]:
    """Shared substantially-active months between two id groups: months where
    some `a` and some `b` were both active, over pairs that aren't the same
    dock (`_` variants, or `same_dock`) — an extra dock bank or a relocation
    hand-off overlaps its twin without being a second station."""
    same = same_dock or _variant_pair
    return {
        ym
        for a in ids_a
        for b in ids_b
        if not same(a, b)
        for ym in _active_months([a], monthly) & _active_months([b], monthly)
    }


def _variant_pair(a: str, b: str) -> bool:
    """True if `a` and `b` are the same station modulo a synthetic `_` suffix
    (the pyrmts-geo fallback-cell alias, e.g. `5308.04` ↔ `5308.04_`). These are
    the same physical station, so the co-activity guard must not split them."""
    return a != b and a.rstrip('_') == b.rstrip('_')


def load_decisions(path: str) -> list[dict]:
    """Reviewed merge/split decisions (`station-merge-decisions.yaml`); `[]`
    if the file is absent."""
    if not exists(path):
        return []
    import yaml
    with open(path) as f:
        return yaml.safe_load(f)['decisions']


def build_union_find(
    summary: DataFrame,
    monthly_counts: dict[str, dict[str, int]],
    review: list | None = None,
    decisions: list[dict] | None = None,
) -> dict[str, str]:
    """Build union-find mapping: id → canonical id (id0).

    Pass 1: Exact normalized name match → union.
    Pass 2: Fuzzy name + nearby coords + temporal adjacency → union.

    Both passes are gated by the co-activity guard (`_co_active`): a candidate
    union is rejected — and appended to `review` — when the two id groups are
    both substantially active in more than `CO_ACTIVE_MAX_MONTHS` shared months.
    The guard compares the **live** groups (every id already unioned into each
    side), since unions are transitive: checking only the ids being joined let
    `5947.06` "E 15 St & 5 Ave" reach "E 16 St & 5 Ave" (co-active since 2024)
    through its 58-ride `6022.04_Pillar` alias.
    `monthly_counts` is `{id: {ym: ride_count}}` (from `df_in`).

    `decisions` (`station-merge-decisions.yaml`) override the heuristics:
    `merge` ids are unioned up front, bypassing the guard; `split` ids never
    end up in one group, however they'd be reached. Other verdicts (e.g.
    `relabel`) aren't harmonize's to enforce.
    """
    if review is None:
        review = []
    uf = UnionFind()
    ids = summary.index.tolist()

    # Pre-compute normalized names
    norm_names = {
        sid: normalize_name(summary.loc[sid, 'primary_name'])
        for sid in ids
    }

    # Filter out junk stations
    non_junk_ids = [sid for sid in ids if not is_junk(summary.loc[sid, 'primary_name'])]
    junk_ids = set(ids) - set(non_junk_ids)
    if junk_ids:
        err(f"Filtered {len(junk_ids)} junk station IDs")

    # Initialize all IDs in union-find
    for sid in ids:
        uf.find(sid)
    # Live group membership per root (maintained across both passes).
    group: dict[str, list[str]] = {sid: [sid] for sid in ids}
    has_ll = 'lat' in summary.columns

    decided_merge: dict[str, int] = {
        sid: i for i, d in enumerate(decisions or []) if d['verdict'] == 'merge' for sid in d['ids']
    }

    def same_dock(a: str, b: str) -> bool:
        """`_` variants, ids a `merge` decision names together, or the same
        (normalized) name within `SAME_DOCK_M`."""
        if _variant_pair(a, b):
            return True
        if a in decided_merge and decided_merge.get(b) == decided_merge[a]:
            return True
        if not has_ll or not norm_names[a] or norm_names[a] != norm_names[b]:
            return False
        la, lo = summary.loc[a, 'lat'], summary.loc[a, 'lng']
        lb, lob = summary.loc[b, 'lat'], summary.loc[b, 'lng']
        return not (np.isnan(la) or np.isnan(lb)) and haversine(la, lo, lb, lob) <= SAME_DOCK_M

    def co_active(a: str, b: str) -> set[str]:
        return _co_active(members(a), members(b), monthly_counts, same_dock)

    def members(sid: str) -> list[str]:
        return group[uf.find(sid)]

    decisions = decisions or []
    forbidden: set[frozenset[str]] = {
        frozenset((a, b))
        for d in decisions if d['verdict'] == 'split'
        for i, a in enumerate(d['ids']) for b in d['ids'][i + 1:]
    }

    def union(a: str, b: str) -> bool:
        """Union `a`'s and `b`'s groups unless a `split` decision forbids it."""
        ra, rb = uf.find(a), uf.find(b)
        if ra == rb:
            return True
        if forbidden and any(frozenset((x, y)) in forbidden for x in group[ra] for y in group[rb]):
            return False
        merged = group.pop(ra) + group.pop(rb)
        uf.union(a, b)
        group[uf.find(a)] = merged
        return True

    for d in decisions:
        if d['verdict'] != 'merge':
            continue
        present = [sid for sid in d['ids'] if sid in group]
        for sid in present[1:]:
            if not union(present[0], sid):
                raise ValueError(f"merge decision {d['ids']} conflicts with a split decision")

    # Pass 1: Exact normalized name → union
    name_to_ids: dict[str, list[str]] = defaultdict(list)
    for sid in non_junk_ids:
        nn = norm_names[sid]
        if nn:
            name_to_ids[nn].append(sid)

    exact_unions = 0
    exact_rejected = 0
    for nn, group_ids in name_to_ids.items():
        if len(group_ids) > 1:
            for sid in group_ids[1:]:
                shared = co_active(group_ids[0], sid)
                if len(shared) > CO_ACTIVE_MAX_MONTHS:
                    review.append({'pass': 'exact-name', 'a': group_ids[0], 'b': sid, 'shared_months': sorted(shared)})
                    exact_rejected += 1
                    continue
                if union(group_ids[0], sid):
                    exact_unions += 1
    err(f"Pass 1 (exact name): {exact_unions} unions across {len(name_to_ids)} unique names ({exact_rejected} rejected: co-active)")

    # Pass 2: Fuzzy name + nearby coords + temporal adjacency. Candidate pairs
    # (over pass-1 components) are collected first and applied strongest match
    # first (name similarity, then distance): with a guard over live groups,
    # union order decides which of two conflicting candidates wins, and a
    # renumber's true successor ("Frost St & Meeker St" → "... Meeker Ave")
    # must beat a nearby co-active lookalike ("Leonard St & Meeker Ave").
    fuzzy_unions = 0
    components: dict[str, list[str]] = defaultdict(list)
    for sid in non_junk_ids:
        components[uf.find(sid)].append(sid)

    def ym_diff(ym1, ym2):
        """Months between two YYYYMM strings."""
        y1, m1 = int(ym1[:4]), int(ym1[4:])
        y2, m2 = int(ym2[:4]), int(ym2[4:])
        return (y2 - y1) * 12 + (m2 - m1)

    reps = list(components.keys())
    candidates: list[tuple[float, float, str, str]] = []
    for i, rep_a in enumerate(reps):
        ids_a = components[rep_a]
        nn_a = norm_names[ids_a[0]]
        if not nn_a:
            continue
        lat_a = summary.loc[ids_a[0], 'lat'] if has_ll else np.nan
        lng_a = summary.loc[ids_a[0], 'lng'] if has_ll else np.nan
        last_a = max(summary.loc[sid, 'last_ym'] for sid in ids_a)
        first_a = min(summary.loc[sid, 'first_ym'] for sid in ids_a)

        for rep_b in reps[i + 1:]:
            ids_b = components[rep_b]
            nn_b = norm_names[ids_b[0]]
            if not nn_b:
                continue

            # Name similarity
            ratio = SequenceMatcher(None, nn_a, nn_b).ratio()
            if ratio <= 0.7:
                continue

            # Reject if names differ only by street number
            # (e.g. "W 63 St & Broadway" vs "W 67 St & Broadway")
            if names_differ_only_by_number(nn_a, nn_b):
                continue

            # Location proximity (if we have coords)
            lat_b = summary.loc[ids_b[0], 'lat'] if has_ll else np.nan
            lng_b = summary.loc[ids_b[0], 'lng'] if has_ll else np.nan
            dist = np.nan
            if not (np.isnan(lat_a) or np.isnan(lat_b)):
                dist = haversine(lat_a, lng_a, lat_b, lng_b)
                if dist > 100:
                    continue
            # If no coords available, require near-exact name similarity
            elif ratio < 0.95:
                continue

            # Temporal adjacency: overlap, or a gap of at most 6 months
            last_b = max(summary.loc[sid, 'last_ym'] for sid in ids_b)
            first_b = min(summary.loc[sid, 'first_ym'] for sid in ids_b)
            if min(ym_diff(last_a, first_b), ym_diff(last_b, first_a)) > 6:
                continue
            candidates.append((-ratio, 0.0 if np.isnan(dist) else dist, rep_a, rep_b))

    for _, _, rep_a, rep_b in sorted(candidates):
        if uf.find(rep_a) == uf.find(rep_b):
            continue
        # Co-activity guard: reject a fuzzy union of two groups that are both
        # substantially active in the same month(s) — distinct stations, not
        # a renumber. Flag borderline cases (exactly the tolerance) for review.
        shared = co_active(rep_a, rep_b)
        if len(shared) > CO_ACTIVE_MAX_MONTHS:
            review.append({'pass': 'fuzzy', 'a': rep_a, 'b': rep_b, 'shared_months': sorted(shared)})
            continue
        if not union(rep_a, rep_b):
            continue
        if shared:
            review.append({'pass': 'fuzzy-borderline', 'a': rep_a, 'b': rep_b, 'shared_months': sorted(shared), 'merged': True})
        fuzzy_unions += 1

    err(f"Pass 2 (fuzzy): {fuzzy_unions} additional unions ({sum(1 for r in review if r['pass']=='fuzzy')} rejected: co-active)")

    # Assign canonical IDs: most recent active ID per component
    components_final: dict[str, list[str]] = defaultdict(list)
    for sid in ids:
        components_final[uf.find(sid)].append(sid)

    id_map: dict[str, str] = {}
    for root, group_ids in components_final.items():
        # Pick canonical ID: prefer most recent last_ym, then largest total_count
        best = max(
            group_ids,
            key=lambda sid: (summary.loc[sid, 'last_ym'], summary.loc[sid, 'total_count']),
        )
        for sid in group_ids:
            id_map[sid] = best

    return id_map


def extract_day_observations(parquet_path: Path) -> DataFrame:
    """Extract station observations at day level from a consolidated parquet.

    Returns DataFrame with columns: date, id, name, lat, lng, ym
    where date is YYMMDD string, lat/lng are rounded to 4 decimal places, and
    ym is the source parquet's month (YYYYMM). A month's parquet holds the
    rides *ending* in it, so its start times reach into earlier months: ym,
    not date, says which parquet a row came from.
    """
    df = pd.read_parquet(parquet_path, columns=[
        'Start Time', 'Start Station ID', 'Start Station Name',
        'Start Station Latitude', 'Start Station Longitude',
        'Stop Time', 'End Station ID', 'End Station Name',
        'End Station Latitude', 'End Station Longitude',
    ])

    observations = []
    for prefix, time_col in [('Start', 'Start Time'), ('End', 'Stop Time')]:
        obs = pd.DataFrame({
            'date': df[time_col].dt.strftime('%y%m%d'),
            'id': df[f'{prefix} Station ID'].astype(str),
            'name': df[f'{prefix} Station Name'].astype(str),
            'lat': df[f'{prefix} Station Latitude'],
            'lng': df[f'{prefix} Station Longitude'],
        })
        observations.append(obs)

    combined = pd.concat(observations, ignore_index=True)
    # Drop rows with missing station info
    combined = combined.dropna(subset=['id', 'name', 'lat', 'lng'])
    combined = combined[combined['id'].str.strip() != '']

    # Group by (date, id, name), compute mean lat/lng, round to 4 decimals
    grouped = combined.groupby(['date', 'id', 'name']).agg(
        lat=('lat', 'mean'),
        lng=('lng', 'mean'),
    ).reset_index()
    grouped['lat'] = grouped['lat'].round(4)
    grouped['lng'] = grouped['lng'].round(4)
    grouped['ym'] = parquet_path.stem

    return grouped


def _extract_observations_parallel(parquets: list[Path]) -> DataFrame:
    """Extract day-level observations from multiple parquets in parallel."""
    if len(parquets) <= 2:
        dfs = []
        for p in parquets:
            err(f"  Processing {p.name}...")
            dfs.append(extract_day_observations(p))
        return pd.concat(dfs, ignore_index=True)

    # Each worker materializes a month's start+end observations as Python
    # strings (~10M rows for a 2025 summer month); 8 at once OOM'd a 64 GB
    # Fargate task. `CTBK_HARMONIZE_WORKERS` caps it where memory is tighter.
    max_workers = min(int(os.environ.get('CTBK_HARMONIZE_WORKERS', 8)), len(parquets))
    with ProcessPoolExecutor(max_workers=max_workers) as pool:
        err(f"  Using {max_workers} workers")
        results = list(pool.map(extract_day_observations, parquets))
    return pd.concat(results, ignore_index=True)


def build_spans(
    observations: DataFrame,
    id_map: dict[str, str],
) -> DataFrame:
    """Build station spans from day-level observations.

    Each span = a period where a station had consistent (id, name, ~location).

    Returns DataFrame with columns: id0, id, name, lat, lng, first, last
    """
    if observations.empty:
        return pd.DataFrame(columns=['id0', 'id', 'name', 'lat', 'lng', 'first', 'last'])

    # For each (id, name) pair: first_date, last_date, mean lat/lng
    spans = observations.groupby(['id', 'name']).agg(
        first=('date', 'min'),
        last=('date', 'max'),
        lat=('lat', 'mean'),
        lng=('lng', 'mean'),
    ).reset_index()
    spans['lat'] = spans['lat'].round(4)
    spans['lng'] = spans['lng'].round(4)

    # Assign id0 from union-find
    spans['id0'] = spans['id'].map(id_map)
    # IDs not in the map keep themselves as id0
    spans['id0'] = spans['id0'].fillna(spans['id'])

    # Reorder columns
    spans = spans[['id0', 'id', 'name', 'lat', 'lng', 'first', 'last']]
    spans = spans.sort_values(['id0', 'first', 'id']).reset_index(drop=True)

    return spans


def build_spans_from_meta_hists(
    summary: DataFrame,
    id_map: dict[str, str],
) -> DataFrame:
    """Build station spans from meta_hist summary (month-level granularity).

    Fallback when consolidated parquets aren't available — uses first/last YM
    from meta_hists instead of day-level dates.
    """
    rows = []
    for sid, row in summary.iterrows():
        id0 = id_map.get(sid, sid)
        lat = row.get('lat', np.nan)
        lng = row.get('lng', np.nan)
        if not np.isnan(lat):
            lat = round(lat, 4)
        if not np.isnan(lng):
            lng = round(lng, 4)
        rows.append({
            'id0': id0,
            'id': sid,
            'name': row['primary_name'],
            'lat': lat,
            'lng': lng,
            'first': row['first_ym'],
            'last': row['last_ym'],
        })
    spans = DataFrame(rows)
    spans = spans.sort_values(['id0', 'first', 'id']).reset_index(drop=True)
    return spans


def write_id_map_json(id_map: dict[str, str], path: str):
    """Write station-id-map.json."""
    parent = dirname(path)
    if not exists(parent):
        Path(parent).mkdir(parents=True, exist_ok=True)
    # Sort by key for deterministic output
    sorted_map = dict(sorted(id_map.items()))
    with open(path, 'w') as f:
        json.dump(sorted_map, f, indent=2)
        f.write('\n')
    err(f"Wrote {path} ({len(sorted_map)} entries)")


def write_births_json(
    id_map: dict[str, str],
    spans: DataFrame,
    path: str,
):
    """Write station-births.json: maps every historical station ID to its canonical station's birth date (YYMMDD)."""
    canon_births = spans.groupby('id0')['first'].min()
    births = {sid: canon_births[cid] for sid, cid in id_map.items() if cid in canon_births.index}
    sorted_births = dict(sorted(births.items()))
    parent = dirname(path)
    if not exists(parent):
        Path(parent).mkdir(parents=True, exist_ok=True)
    with open(path, 'w') as f:
        json.dump(sorted_births, f, separators=(',', ':'))
        f.write('\n')
    err(f"Wrote {path} ({len(sorted_births)} entries)")


def write_mappings_yaml(spans: DataFrame, path: str):
    """Write station-mappings.yaml with ruamel.yaml (comment-preserving)."""
    from ruamel.yaml import YAML

    yaml = YAML()
    yaml.default_flow_style = False

    # Load existing file to preserve comments
    existing = None
    if exists(path):
        with open(path) as f:
            existing = yaml.load(f)

    # Build station data from spans
    stations = {}
    for id0, group in spans.groupby('id0'):
        group = group.sort_values('first')
        # Use most recent span's name/lat/lng as current
        latest = group.iloc[-1]
        ids = {}
        for _, row in group.iterrows():
            last = str(row['last']) if pd.notna(row['last']) else ''
            ids[str(row['id'])] = f"{row['first']}-{last}"
        station = {
            'name': str(latest['name']) if pd.notna(latest['name']) else '',
            'lat': float(latest['lat']) if pd.notna(latest['lat']) else None,
            'lng': float(latest['lng']) if pd.notna(latest['lng']) else None,
            'first': str(group['first'].dropna().min()) if group['first'].notna().any() else '',
            'ids': ids,
        }
        stations[str(id0)] = station

    data = {'stations': stations}

    # Merge with existing data to preserve comments
    if existing and 'stations' in existing:
        for sid, station_data in data['stations'].items():
            if sid in existing['stations']:
                # Update values but existing CommentedMap preserves comments
                for key, val in station_data.items():
                    existing['stations'][sid][key] = val
            else:
                existing['stations'][sid] = station_data
        # Remove stations no longer present
        for sid in list(existing['stations'].keys()):
            if sid not in data['stations']:
                del existing['stations'][sid]
        output = existing
    else:
        output = data

    parent = dirname(path)
    if not exists(parent):
        Path(parent).mkdir(parents=True, exist_ok=True)
    with open(path, 'w') as f:
        yaml.dump(output, f)
    err(f"Wrote {path} ({len(stations)} stations)")


def compute_stats(
    id_map: dict[str, str],
    spans: DataFrame,
    summary: DataFrame,
):
    """Print summary statistics."""
    # Canonical station count
    canonical_ids = set(id_map.values())
    multi_id = {
        id0: [sid for sid, cid in id_map.items() if cid == id0]
        for id0 in canonical_ids
    }
    multi_id_stations = {id0: ids for id0, ids in multi_id.items() if len(ids) > 1}

    total_ids = len(id_map)
    n_canonical = len(canonical_ids)
    n_multi = len(multi_id_stations)
    junk_count = sum(1 for sid in summary.index if is_junk(summary.loc[sid, 'primary_name']))

    err(f"\n=== Station Harmonization Stats ===")
    err(f"Total unique station IDs: {total_ids}")
    err(f"Canonical stations (id0s): {n_canonical}")
    err(f"Multi-ID stations: {n_multi}")
    err(f"Junk/excluded stations: {junk_count}")
    if not spans.empty:
        err(f"Total spans: {len(spans)}")
        first_notna = spans['first'].dropna().astype(str)
        last_notna = spans['last'].dropna().astype(str)
        first_min = first_notna.min() if not first_notna.empty else '?'
        last_max = last_notna.max() if not last_notna.empty else '(all active)'
        err(f"Date range: {first_min} - {last_max}")

    # Largest clusters
    if multi_id_stations:
        err(f"\nLargest clusters (top 10):")
        largest = sorted(multi_id_stations.items(), key=lambda x: len(x[1]), reverse=True)[:10]
        for id0, ids in largest:
            name = summary.loc[id0, 'primary_name'] if id0 in summary.index else '?'
            err(f"  {id0} ({name}): {len(ids)} IDs → {ids}")


CONS_DEP_RE = re.compile(r'(?:^|/)normalized/(\d{6})\.parquet$')


@dataclass
class ObservationsPlan:
    """Consolidated months (YYYYMM) the observations cache reuses, (re-)extracts, and drops rows for."""
    reuse: list[str]
    extract: list[str]
    drop: list[str]


def file_md5(path: Path) -> str:
    from hashlib import md5
    h = md5()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


class StationHarmonize:
    """Station harmonization: global computation (not per-month)."""
    NAMES = ['station_harmonize', 'sh']

    def __init__(self, root: str | None = None):
        self.root = root or S3

    @property
    def history_url(self) -> str:
        return join(self.root, DIR, 'station-history.parquet')

    @property
    def id_map_url(self) -> str:
        return join(self.root, DIR, 'station-id-map.json')

    @property
    def yaml_url(self) -> str:
        return join(self.root, DIR, 'station-mappings.yaml')

    @property
    def births_url(self) -> str:
        return join(self.root, DIR, 'station-births.json')

    @property
    def observations_url(self) -> str:
        return join(self.root, DIR, 'station-observations.parquet')

    def output_urls(self) -> list[str]:
        return [self.history_url, self.id_map_url, self.yaml_url, self.births_url]

    @property
    def cons_dir(self) -> Path:
        return Path(self.root, BKT, 'normalized')

    def cons_md5s(self) -> dict[str, str]:
        """Each consolidated month's md5 (YYYYMM → md5), from the tracked `.dvc`s; the parquets needn't be local."""
        from dvx.run.dvc_files import read_dvc_file
        return {
            dvc.name[:6]: read_dvc_file(dvc).md5
            for dvc in sorted(self.cons_dir.glob('??????.parquet.dvc'))
        }

    def meta_hist_paths(self) -> list[Path]:
        """Every tracked meta_hist parquet (`in_*` and `il_*`), local or not."""
        return [
            dvc.with_suffix('')
            for dvc in sorted(Path(self.root, META_HIST_DIR).glob('i[ln]_*.parquet.dvc'))
        ]

    def observations_plan(self, full: bool) -> 'ObservationsPlan':
        """Which consolidated months the observations cache can reuse, and which to (re-)extract.

        The cache's `.dvc` records the md5 of every consolidated month it was
        built from (`meta.computation.deps`). A month is reusable iff its
        parquet still has that md5; new and changed months are extracted, and
        rows from changed or removed months are dropped first.
        """
        from dvx.run.dvc_files import read_dvc_file
        cons = self.cons_md5s()
        info = None if full else read_dvc_file(Path(self.observations_url))
        if info is None:
            return ObservationsPlan(reuse=[], extract=sorted(cons), drop=[])
        built = {}
        for dep, md5 in info.deps.items():
            m = CONS_DEP_RE.search(dep)
            if m:
                built[m[1]] = md5
        if not built:
            raise click.ClickException(
                f"{self.observations_url}.dvc records no consolidated-month deps, so the months its "
                f"observations cover are unknown; rebuild with `-f`"
            )
        reuse = sorted(ym for ym, md5 in built.items() if cons.get(ym) == md5)
        return ObservationsPlan(
            reuse=reuse,
            extract=sorted(set(cons) - set(reuse)),
            drop=sorted(set(built) - set(reuse)),
        )

    def pull_inputs(self, full: bool = False):
        """`dvx pull` what `create` needs and lacks locally: every meta_hist, the observations cache, and the consolidated months to extract."""
        from utz import run
        plan = self.observations_plan(full)
        paths = [p for p in self.meta_hist_paths() if not p.exists()]
        obs = Path(self.observations_url)
        if plan.reuse and not obs.exists():
            paths.append(obs)
        paths += [p for ym in plan.extract if not (p := self.cons_dir / f'{ym}.parquet').exists()]
        if not paths:
            err("All harmonize inputs are local")
            return
        err(f"Pulling {len(paths)} harmonize input(s)...")
        run('dvx', 'pull', *[f'{p}.dvc' for p in paths])

    def observations_artifact(self):
        """The observations cache as a DVX artifact: deps on every consolidated month, so `dvx status` marks it stale when a month lands or changes."""
        from dvx.run.artifact import Artifact, Computation
        deps = [Artifact.from_dvc(str(self.cons_dir / f'{ym}.parquet')) for ym in sorted(self.cons_md5s())]
        return Artifact(
            path=Path(self.observations_url),
            computation=Computation(cmd='ctbk station-harmonize create', deps=deps),
        )

    def observations(self, full: bool = False, workflow: int = 1) -> DataFrame:
        """Day-level observations over every consolidated month: the cache's still-current months plus fresh extractions. Rewrites the cache (and its `.dvc`, per `workflow`) when anything changed."""
        from ctbk.cli.workflow import Workflow, run_workflow
        plan = self.observations_plan(full)
        obs_path = self.observations_url
        paths = [self.cons_dir / f'{ym}.parquet' for ym in plan.extract]
        missing = [p for p in paths if not p.exists()]
        if missing:
            raise click.ClickException(
                f"{len(missing)} consolidated month(s) to extract aren't local: "
                f"{', '.join(p.stem for p in missing)}; `dvx pull` them, or pass `-p`"
            )
        cons = self.cons_md5s()
        mismatched = [p for p in paths if file_md5(p) != cons[p.stem]]
        if mismatched:
            raise click.ClickException(
                f"Local consolidated parquet(s) don't match their `.dvc`: "
                f"{', '.join(p.stem for p in mismatched)}; `dvx pull -f` them"
            )

        cached = None
        if plan.reuse:
            err(f"Loading cached observations from {obs_path}...")
            t_cache = time()
            cached = pd.read_parquet(obs_path)
            if plan.drop:
                untagged = 'ym' not in cached or cached['ym'].isna().any()
                if untagged:
                    raise click.ClickException(
                        f"Consolidated month(s) {', '.join(plan.drop)} changed since the observations cache was "
                        f"built, and some cached rows predate per-month tagging (`ym`); rebuild with `-f`"
                    )
                cached = cached[~cached['ym'].isin(plan.drop)]
            err(f"  {len(cached)} cached observations from {len(plan.reuse)} month(s) (loaded in {time() - t_cache:.1f}s)")

        if not paths and not plan.drop:
            err(f"  No new months to process (all {len(plan.reuse)} months cached)")
            return cached

        new_obs = None
        if paths:
            err(f"Extracting day-level observations from {len(paths)} consolidated month(s): {[p.stem for p in paths]}")
            t_extract = time()
            new_obs = _extract_observations_parallel(paths)
            err(f"  {len(new_obs)} new observations ({time() - t_extract:.1f}s)")
        all_obs = pd.concat([df for df in (cached, new_obs) if df is not None], ignore_index=True)

        err(f"Saving observations cache to {obs_path}...")
        parent = dirname(obs_path)
        if not exists(parent):
            Path(parent).mkdir(parents=True, exist_ok=True)
        all_obs.to_parquet(obs_path, index=False)
        run_workflow([obs_path], Workflow(min(workflow, Workflow.ADD)), artifacts=[self.observations_artifact()])
        return all_obs

    def create(self, full: bool = False, pull: bool = False, workflow: int = 1):
        t0 = time()
        root = self.root
        if pull:
            self.pull_inputs(full)
        missing = [p for p in self.meta_hist_paths() if not p.exists()]
        if missing:
            raise click.ClickException(
                f"{len(missing)} tracked meta_hist(s) aren't local (e.g. {missing[0]}); an id map built "
                f"without them drops or mis-merges stations. `dvx pull` them, or pass `-p`"
            )
        err(f"Loading meta_hists from {root}...")
        df_in, df_il = load_meta_hists(root)
        err(f"Loaded {len(df_in)} in_ rows, {len(df_il)} il_ rows")

        err("Building per-ID summaries...")
        summary = build_id_summaries(df_in, df_il)
        err(f"  {len(summary)} unique station IDs")

        err("Building union-find (station ID mapping)...")
        # Per-(id, month) ride counts for the co-activity guard: two ids both
        # substantially active in the same month are distinct stations, never a
        # renumber, so they must not be union-merged (however similar/close).
        mc = df_in.groupby(['id', 'ym'])['count'].sum()
        monthly_counts: dict[str, dict[str, int]] = {}
        for (sid, ym), c in mc.items():
            monthly_counts.setdefault(sid, {})[ym] = int(c)
        review: list = []
        decisions = load_decisions(self.id_map_url.replace('station-id-map.json', 'station-merge-decisions.yaml'))
        id_map = build_union_find(summary, monthly_counts, review, decisions)
        if review:
            import json as _json
            review_path = self.id_map_url.replace('station-id-map.json', 'station-merge-review.json')
            parent = dirname(review_path)
            if parent and not exists(parent):
                Path(parent).mkdir(parents=True, exist_ok=True)
            with open(review_path, 'w') as f:
                _json.dump(review, f, indent=2)
            rejected = sum(1 for r in review if r['pass'] in ('exact-name', 'fuzzy'))
            err(f"  Co-activity guard: {rejected} candidate merges rejected as distinct "
                f"co-active stations, {len(review) - rejected} borderline flagged → {review_path}")

        # Day-level spans from the consolidated months' observations
        has_cons = bool(self.cons_md5s())
        if has_cons:
            spans = build_spans(self.observations(full, workflow), id_map)
        else:
            err("No consolidated months tracked; using meta_hist month-level spans")
            spans = build_spans_from_meta_hists(summary, id_map)

        # Merge: use day-level spans where available, fill with meta_hist spans for other IDs
        if has_cons:
            day_ids = set(spans['id'].unique())
            missing_ids = set(summary.index) - day_ids
            if missing_ids:
                err(f"  {len(missing_ids)} IDs only in meta_hists (no consolidated data)")
                mh_spans = build_spans_from_meta_hists(
                    summary.loc[summary.index.isin(missing_ids)],
                    id_map,
                )
                spans = pd.concat([spans, mh_spans], ignore_index=True)
                spans = spans.sort_values(['id0', 'first', 'id']).reset_index(drop=True)

        # Determine which spans are "still active" (last seen in most recent month)
        last_notna = spans['last'].dropna()
        if not last_notna.empty:
            most_recent = last_notna.astype(str).max()
            spans.loc[spans['last'] == most_recent, 'last'] = None

        # Write outputs
        err(f"\nWriting {self.history_url}...")
        parent = dirname(self.history_url)
        if not exists(parent):
            Path(parent).mkdir(parents=True, exist_ok=True)
        spans.to_parquet(self.history_url, index=False)
        err(f"  {len(spans)} spans")

        write_id_map_json(id_map, self.id_map_url)
        write_mappings_yaml(spans, self.yaml_url)
        write_births_json(id_map, spans, self.births_url)

        compute_stats(id_map, spans, summary)
        err(f"\nTotal time: {time() - t0:.1f}s")


# --- CLI ---

class HarmonizeCommandGroup(StableCommandOrder):
    ALIASES = StationHarmonize.NAMES


@ctbk.group('station-harmonize', cls=HarmonizeCommandGroup, help="Station harmonization: map all historical IDs to canonical current IDs, build day-level station history.")
def station_harmonize():
    pass


@station_harmonize.command(help="Print output URLs")
def urls():
    sh = StationHarmonize()
    for url in sh.output_urls():
        print(url)


@station_harmonize.command(help="Create station history outputs (parquet, JSON, YAML). Incremental: reuses the observations cache for every consolidated month whose md5 its `.dvc` recorded, and extracts the rest.")
@option('-f', '--full', is_flag=True, help="Force full rebuild, ignoring cached observations")
@option('-p', '--pull', is_flag=True, help="`dvx pull` the inputs that aren't local first: meta_hists, the observations cache, and the consolidated months to extract")
@option('-w', '--workflow', type=int, default=1, help="1 (default): record the observations cache's `.dvc` (hash + deps) and cache its bytes; 0: compute only")
def create(full, pull, workflow):
    sh = StationHarmonize()
    sh.create(full=full, pull=pull, workflow=workflow)


@station_harmonize.command(help="Generate station-births.json from existing outputs")
def births():
    sh = StationHarmonize()
    if not exists(sh.history_url):
        raise click.ClickException(f"No station-history.parquet found at {sh.history_url}. Run `create` first.")
    if not exists(sh.id_map_url):
        raise click.ClickException(f"No station-id-map.json found at {sh.id_map_url}. Run `create` first.")
    spans = pd.read_parquet(sh.history_url)
    with open(sh.id_map_url) as f:
        id_map = json.load(f)
    write_births_json(id_map, spans, sh.births_url)


@station_harmonize.command(help="Print summary statistics from existing outputs")
def stats():
    sh = StationHarmonize()
    history_path = sh.history_url
    id_map_path = sh.id_map_url

    if not exists(history_path):
        raise click.ClickException(f"No station-history.parquet found at {history_path}. Run `create` first.")

    spans = pd.read_parquet(history_path)
    with open(id_map_path) as f:
        id_map = json.load(f)

    # Rebuild summary minimally for stats
    df_in, df_il = load_meta_hists(S3)
    summary = build_id_summaries(df_in, df_il)
    compute_stats(id_map, spans, summary)


@station_harmonize.command('trailing-zero-audit', help="Audit the `cons` trailing-zero id corruption (`specs/station-id-trailing-zero.md`) from the local station meta_hists: detect the `N`→`N0` pairs, un-corrupt the meta_hists, re-run the id-map on them (with `station-merge-decisions.yaml`), and write `station-trailing-zero-repairs.json` (per pair: monthly visits of each station, and canonical/region before vs after). Prints per-region visit deltas.")
@option('-n', '--dry-run', is_flag=True, help="Print the impact; don't write the repairs file.")
def trailing_zero_audit(dry_run: bool):
    from ctbk.stations.trailing_zero import detect_pairs, regional_impact, repairs, uncorrupt

    sh = StationHarmonize()
    df_in, df_il = load_meta_hists(S3)
    pairs = detect_pairs(df_in)
    err(f"{len(pairs)} corrupted N→N0 pairs")
    din, dil = uncorrupt(df_in, df_il, pairs)
    summary = build_id_summaries(din, dil)
    mc = din.groupby(['id', 'ym'])['count'].sum()
    monthly: dict[str, dict[str, int]] = {}
    for (sid, ym), c in mc.items():
        monthly.setdefault(sid, {})[ym] = int(c)
    decisions = load_decisions(sh.id_map_url.replace('station-id-map.json', 'station-merge-decisions.yaml'))
    idm_after = build_union_find(summary, monthly, [], decisions)
    with open(sh.id_map_url) as f:
        idm_before = json.load(f)
    with open('www/public/assets/stations-regional.json') as f:
        stations = json.load(f)
    reps = repairs(df_in, din, dil, pairs, idm_before, idm_after, stations)
    impact = regional_impact(reps).groupby('region')[['before', 'after', 'delta']].sum()
    err(f"station visits by region, repaired pairs only:\n{impact.to_string()}")
    if dry_run:
        return
    out = sh.id_map_url.replace('station-id-map.json', 'station-trailing-zero-repairs.json')
    with open(out, 'w') as f:
        json.dump(reps, f, separators=(',', ':'))
        f.write('\n')
    err(f"Wrote {out} ({len(reps)} repairs)")


@station_harmonize.command(help="List mid-life station closures: runs of days a (canonical) station has no rides, with activity before and after (from `station-observations.parquet`). Tab-separated: station, name, first, last, days; longest first.")
@option('-a', '--min-active', type=int, default=60, help="Observed days required on each side of a gap.")
@option('-d', '--min-days', type=int, default=14, help="Minimum closure length, in system-active days.")
@option('-n', '--limit', type=int, help="Print at most this many closures.")
@option('-o', '--output', help="Also write them as JSON (`{id: [[first, last], …]}`, keyed by canonical and raw ids) here, e.g. `www/public/assets/station-closures.json` (the station page's \"Station inactive\" bands).")
def gaps(min_active: int, min_days: int, limit: int | None, output: str | None):
    from ctbk.stations.closures import closures, closures_by_id

    sh = StationHarmonize()
    stations_dir = dirname(sh.id_map_url)
    obs = pd.read_parquet(join(stations_dir, 'station-observations.parquet'), columns=['date', 'id', 'name'])
    with open(join(stations_dir, 'station-canonicalize-map.json')) as f:
        canon = json.load(f)
    found = closures(obs, canon, min_days=min_days, min_active=min_active)
    err(f"{len(found)} closures ≥ {min_days}d")
    for c in found[:limit]:
        print(f"{c.station}\t{c.name}\t{c.first}\t{c.last}\t{c.days}")
    if output:
        by_id = closures_by_id(found, canon)
        with open(output, 'w') as f:
            json.dump(by_id, f, separators=(',', ':'))
            f.write('\n')
        err(f"Wrote {output} ({len(by_id)} ids)")
