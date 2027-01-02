"""Incremental `station-harmonize`: which consolidated months the observations cache reuses.

The cache's `.dvc` records, as deps, the md5 of each consolidated month it was
built from. A month is reused iff its parquet still has that md5, so a new
month is always extracted, and a changed one is re-extracted. (The cache used
to infer its months from observation dates: a month's parquet holds rides
*ending* in it, so November's Oct 31 start times marked October as done.)
"""
from pathlib import Path

import click
import pandas as pd
import pytest
from dvx.run.dvc_files import read_dvc_file, write_dvc_file

from ctbk.stations.harmonize import ObservationsPlan, StationHarmonize, file_md5

ROOT = 's3'
OBS = 's3/ctbk/stations/station-observations.parquet'


def write_cons(ym: str, rides: list[tuple[str, str, str]]):
    """Write `normalized/<ym>.parquet` + its `.dvc`; rides: (start time, stop time, station id)."""
    path = Path(ROOT, 'ctbk', 'normalized', f'{ym}.parquet')
    path.parent.mkdir(parents=True, exist_ok=True)
    df = pd.DataFrame([
        {
            'Start Time': pd.Timestamp(start), 'Start Station ID': sid, 'Start Station Name': f'Station {sid}',
            'Start Station Latitude': 40.7, 'Start Station Longitude': -74.0,
            'Stop Time': pd.Timestamp(stop), 'End Station ID': sid, 'End Station Name': f'Station {sid}',
            'End Station Latitude': 40.7, 'End Station Longitude': -74.0,
        }
        for start, stop, sid in rides
    ])
    df.to_parquet(path, index=False)
    write_dvc_file(output_path=path, md5=file_md5(path), size=path.stat().st_size)


def observed(df: pd.DataFrame) -> list[tuple[str, str, str]]:
    return sorted(zip(df['ym'], df['date'], df['id']))


@pytest.fixture
def sh(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    dvx_adds = []
    # `run_workflow`'s `dvx add` caches the bytes in the repo's DVX cache; not under test here.
    monkeypatch.setattr('utz.run', lambda *args, **kwargs: dvx_adds.append(args))
    sh = StationHarmonize(root=ROOT)
    sh.dvx_adds = dvx_adds
    return sh


def test_new_month_is_extracted_even_when_a_later_month_has_its_dates(sh):
    write_cons('202611', [('2026-10-31 23:50', '2026-11-01 00:10', '1'), ('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    first = sh.observations()
    assert observed(first) == [('202611', '261031', '1'), ('202611', '261101', '1'), ('202611', '261105', '2')]
    assert sh.dvx_adds == [('dvx', 'add', '-f', OBS)]
    assert read_dvc_file(Path(OBS)).cmd == 'ctbk station-harmonize create'

    write_cons('202610', [('2026-10-10 09:00', '2026-10-10 09:30', '3')])
    assert sh.observations_plan(full=False) == ObservationsPlan(reuse=['202611'], extract=['202610'], drop=[])
    second = sh.observations()
    assert observed(second) == [
        ('202610', '261010', '3'),
        ('202611', '261031', '1'),
        ('202611', '261101', '1'),
        ('202611', '261105', '2'),
    ]
    assert sh.observations_plan(full=False) == ObservationsPlan(reuse=['202610', '202611'], extract=[], drop=[])


def test_changed_month_replaces_its_rows(sh):
    write_cons('202610', [('2026-10-10 09:00', '2026-10-10 09:30', '3')])
    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    sh.observations()

    write_cons('202611', [('2026-11-06 08:00', '2026-11-06 08:20', '4')])
    assert sh.observations_plan(full=False) == ObservationsPlan(reuse=['202610'], extract=['202611'], drop=['202611'])
    assert observed(sh.observations()) == [('202610', '261010', '3'), ('202611', '261106', '4')]


def test_unchanged_months_leave_the_cache_alone(sh):
    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    sh.observations()
    before = Path(OBS).read_bytes()
    sh.dvx_adds.clear()
    assert observed(sh.observations()) == [('202611', '261105', '2')]
    assert sh.dvx_adds == []
    assert Path(OBS).read_bytes() == before


def test_untagged_rows_of_a_changed_month_need_a_full_rebuild(sh):
    write_cons('202610', [('2026-10-10 09:00', '2026-10-10 09:30', '3')])
    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    sh.observations()
    legacy = pd.read_parquet(OBS).drop(columns=['ym'])
    legacy.to_parquet(OBS, index=False)

    write_cons('202611', [('2026-11-06 08:00', '2026-11-06 08:20', '4')])
    with pytest.raises(click.ClickException) as e:
        sh.observations()
    assert e.value.message == (
        "Consolidated month(s) 202611 changed since the observations cache was built, and some cached rows "
        "predate per-month tagging (`ym`); rebuild with `-f`"
    )


def test_untagged_rows_of_unchanged_months_are_kept_beside_new_tagged_ones(sh):
    write_cons('202610', [('2026-10-10 09:00', '2026-10-10 09:30', '3')])
    sh.observations()
    legacy = pd.read_parquet(OBS).drop(columns=['ym'])
    legacy.to_parquet(OBS, index=False)

    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    sh.observations()
    written = pd.read_parquet(OBS)
    assert [(None if pd.isna(ym) else ym, date, sid) for ym, date, sid in zip(written['ym'], written['date'], written['id'])] == [
        (None, '261010', '3'),
        ('202611', '261105', '2'),
    ]


def test_months_to_extract_must_be_local(sh):
    write_cons('202610', [('2026-10-10 09:00', '2026-10-10 09:30', '3')])
    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    sh.observations()
    write_cons('202612', [('2026-12-01 08:00', '2026-12-01 08:20', '2')])
    Path(ROOT, 'ctbk', 'normalized', '202612.parquet').unlink()
    with pytest.raises(click.ClickException) as e:
        sh.observations()
    assert e.value.message == "1 consolidated month(s) to extract aren't local: 202612; `dvx pull` them, or pass `-p`"


def test_a_cache_without_recorded_months_is_refused(sh):
    write_cons('202611', [('2026-11-05 08:00', '2026-11-05 08:20', '2')])
    Path(OBS).parent.mkdir(parents=True)
    pd.DataFrame({'date': ['261105'], 'id': ['2']}).to_parquet(OBS, index=False)
    write_dvc_file(output_path=Path(OBS), md5=file_md5(Path(OBS)), size=Path(OBS).stat().st_size)
    with pytest.raises(click.ClickException) as e:
        sh.observations_plan(full=False)
    assert e.value.message == (
        f"{OBS}.dvc records no consolidated-month deps, so the months its observations cover are unknown; "
        f"rebuild with `-f`"
    )
    assert sh.observations_plan(full=True) == ObservationsPlan(reuse=[], extract=['202611'], drop=[])
