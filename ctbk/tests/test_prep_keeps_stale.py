"""`ctbk <stage> prep` must not make a stage look up to date without running it.

`prep` (re)writes a stage's `.dvc` provenance (cmd + deps) ahead of a build.
It used dvx's `Artifact.write_dvc()`, which records the deps' *current*
hashes: after a dep was rebuilt, `prep` recorded the new dep hash against the
old output, and `dvx run` then saw the stage as fresh and skipped it. dvx's
`Artifact.refresh_dvc()` keeps the hashes of the last build (same cmd), so
the stage stays stale until it runs.
"""
from pathlib import Path

from click.testing import CliRunner
from dvx.run.dvc_files import read_dvc_file, write_dvc_file

from ctbk.aggregated import AggregatedMonth
from ctbk.cli.base import ctbk
from ctbk.stations.meta_hists import StationMetaHist
from ctbk.stations.modes import ModesMonthJson


def test_prep_after_a_dep_rebuild_keeps_the_stage_stale(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    ym = 202512
    rebuilt = {
        StationMetaHist(ym, "in").url: "a" * 32,
        StationMetaHist(ym, "il").url: "b" * 32,
        AggregatedMonth(ym, "e", "c").url: "c" * 32,
    }
    for url, md5 in rebuilt.items():
        Path(url).parent.mkdir(parents=True, exist_ok=True)
        write_dvc_file(output_path=Path(url), md5=md5, size=1)

    # The stage's last build, against the deps' previous hashes.
    built_against = {url: "0" * 32 for url in rebuilt}
    task = ModesMonthJson(ym)
    out = Path(task.url)
    out.parent.mkdir(parents=True, exist_ok=True)
    write_dvc_file(output_path=out, md5="f" * 32, size=1, cmd=task.cmd, deps=built_against)

    result = CliRunner().invoke(ctbk, ["sm", "prep", str(ym)])
    assert result.exit_code == 0, result.output

    info = read_dvc_file(out)
    assert info.cmd == task.cmd
    assert info.deps == built_against
    assert info.md5 == "f" * 32
