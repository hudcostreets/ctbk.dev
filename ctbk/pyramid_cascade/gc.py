"""Pyramid GC — thin wrapper over `pyrmts_ops.gc_sweep` (moved upstream,
ops-adoption phase 3: pyrmts `specs/pyrmts-ops-adoption.md`). ctbk residue:
the merged-ladder pyramid construction, the `gbfs/` raw-WAL prefix, the
avail genesis, and the registry: `d1_http.ProxyGcRegistry`, which reads and
deletes through the api worker's D1 binding (`gc_rows` / `gc_delete`), not
D1 REST, the path that diverged on 2026-07-28.

`pyramid_name` is required (no `'avail'` default): the expected cover MUST
match the registry rows being swept, or the sweep deletes the *other*
pyramid's rows as "not in cover" — the 2026-07-28 cross-pyramid deletion
bug.
"""
from __future__ import annotations

from datetime import datetime

from pyrmts import merge_lambda_shards, parse_pyramid_yaml, pyramid_from_config
from pyrmts_ops import gc_sweep as _gc_sweep
from pyrmts_ops.gc import GcRegistry, GcReport  # noqa: F401  (re-export)

from .d1_http import ProxyGcRegistry
from .lite import AVAIL_GENESIS

RAW_PREFIX = 'gbfs/'   # raw WAL + friends: never GC-eligible (rebuild backstop)


def gc_sweep(
    config_yaml: str,
    *,
    pyramid_name: str,
    now: datetime | None = None,
    dry_run: bool = False,
    max_deletes: int | None = 5000,
    registry: GcRegistry | None = None,
    storage=None,
) -> GcReport:
    """One sweep of `pyramid_name`. `registry` defaults to the proxy
    (`CTBK_REGISTRY_URL` + `CTBK_REGISTRY_SECRET`); `storage` to the
    config's."""
    from .storage import storage_from_cfg

    cfg = merge_lambda_shards(parse_pyramid_yaml(config_yaml))
    pyramid = pyramid_from_config(cfg, storage if storage is not None else storage_from_cfg(cfg.storage))
    return _gc_sweep(
        pyramid,
        genesis=AVAIL_GENESIS,
        registry=registry if registry is not None else ProxyGcRegistry(pyramid_name),
        pyramid_name=pyramid_name,
        raw_prefixes=(RAW_PREFIX,),
        now=now,
        dry_run=dry_run,
        max_deletes=max_deletes,
    )
