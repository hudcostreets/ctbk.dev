"""Full pipeline update for a given month.

Runs all stages in order: normalize → consolidate → meta-hists → station-harmonize
→ aggregations → station-modes → station-pair-jsons → station-urls JSON.

Equivalent to the old `update.sh`, but as a proper CLI command with DVC integration.
"""
from os.path import exists

from click import argument, option
from utz import err, run
from utz.cli import flag

from ctbk.cli.base import ctbk
from ctbk.cli.git_dvc_cmd import git_dvc_cmd
from ctbk.stations.harmonize import StationHarmonize


@ctbk.command('update')
@git_dvc_cmd
@flag('-S', '--no-station-harmonize', help="Skip station-harmonize (whole-history, but incremental: pulls the meta_hists, the observations cache, and only the consolidated months the cache lacks)")
@flag('-W', '--no-www', help="Skip www asset updates (station URLs and pipeline DAG)")
@argument('ym')
def update(
    ym: str,
    dry_run: bool,
    no_station_harmonize: bool,
    no_www: bool,
) -> str | None:
    """Run full pipeline for a month: normalize through www asset generation."""
    def ctbk_run(*args):
        run('ctbk', *args, dry_run=dry_run)

    # Per-month pipeline stages
    err(f"=== Processing month {ym} ===")

    err(f"--- Normalize ---")
    ctbk_run('norm', 'create', ym)

    err(f"--- Consolidate ---")
    ctbk_run('cons', 'create', ym)

    err(f"--- Station meta-hists ---")
    ctbk_run('smh', 'create', '-gil', ym)
    ctbk_run('smh', 'create', '-gin', ym)

    if not no_station_harmonize:
        err(f"--- Station harmonize ---")
        ctbk_run('station-harmonize', 'create', '-p')
        if not no_www:
            run('cp', StationHarmonize().births_url, 'www/public/assets/station-births.json', dry_run=dry_run)
            ctbk_run('station-harmonize', 'gaps', '-n', '0', '-o', 'www/public/assets/station-closures.json')

    err(f"--- Aggregations ---")
    ctbk_run('agg', 'create', '-ge', '-ac', ym)
    ctbk_run('agg', 'create', '-gse', '-ac', ym)
    ctbk_run('agg', 'create', '-g', 'ymrgtb', '-acd', ym)
    ctbk_run('agg', 'create', '-g', 'ymrgtbs', '-acd', ym)
    ctbk_run('agg', 'create', '-g', 'ymrgtbe', '-acd', ym)

    err(f"--- Station modes ---")
    ctbk_run('sm', 'create', ym)

    err(f"--- Station pair JSONs ---")
    ctbk_run('spj', 'create', ym)

    if not no_www:
        err(f"--- WWW assets ---")
        run('node', 'www/scripts/gen-station-urls.js', dry_run=dry_run)
        ctbk_run('dag', '-fjson', '-o', 'www/public/assets/dag.json')

    return f'Process month {ym}'
