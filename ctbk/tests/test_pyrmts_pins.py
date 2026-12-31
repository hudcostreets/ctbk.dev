"""Batch engine jobs run the pyrmts the CLI, tests and tick Lambda run: `gbfs/engine/Dockerfile`'s `ARG PYRMTS` (the
base `engine-image.yml` builds) is the rev `pyproject.toml` pins. A config using a key newer pyrmts added fails to parse
on an older engine (`rowGroupIndex: unknown keys`)."""
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).parents[2]


def test_engine_image_pins_the_projects_pyrmts():
    sources = tomllib.loads((ROOT / 'pyproject.toml').read_text())['tool']['uv']['sources']
    revs = {name: sources[name]['rev'] for name in ('pyrmts', 'pyrmts-engine', 'pyrmts-ops')}
    (base,) = re.findall(r'^ARG PYRMTS=(\S+)$', (ROOT / 'gbfs' / 'engine' / 'Dockerfile').read_text(), re.M)
    assert revs == dict.fromkeys(revs, base)
