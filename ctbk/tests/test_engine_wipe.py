from click.testing import CliRunner

from ctbk.gbfs_cli import gbfs


def test_wipe_real_refuses_serving_pyramids():
    runner = CliRunner()
    results = [runner.invoke(gbfs, ['engine', 'wipe', '-R', '-n', '-C', name]) for name in ('rides-start', 'rides-end', 'avail-v6', 'smg-v1')]
    assert [(r.exit_code, r.output.strip().splitlines()[-1]) for r in results] == [
        (1, f"Error: refusing -R wipe of {name!r}: not in WIPEABLE_REAL_CONFIGS")
        for name in ('rides-start', 'rides-end', 'avail-v6', 'smg-v1')
    ]
