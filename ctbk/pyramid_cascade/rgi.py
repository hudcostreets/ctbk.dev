"""Index ctbk's shards when they're written (pyrmts `specs/done/write-time-row-group-index.md`).

A writer whose pyramid storage comes from `indexing_storage` indexes every shard it puts, before registering it, as
the config's `rowGroupIndex` says: footers of at least `indexMinFooterBytes`, and shards in rungs at least
`alwaysIndexShards` wide at any footer size (pyrmts `specs/done/always-index-shards.md`). The fill goes to the api
worker's `rgi_put` registry op (its D1 binding; laptop and CI D1 tokens are read-only). Serving refuses an unindexed
footer over `rowGroupIndex.maxFooterBytes` (the api's `MAX_FOOTER_BYTES`, `gbfs/api/src/rg_index.ts`)."""
from __future__ import annotations

from pyrmts import IndexingStorage, PostRowGroupIndexSink, row_group_indexer


def proxy_post(fill: dict) -> None:
    """POST a `RowGroupFill` to the api worker's `rgi_put` op (retried; the op is idempotent)."""
    from .d1_http import _proxy, _proxy_post_retrying
    if _proxy() is None:
        raise RuntimeError(
            f'row-group index: CTBK_REGISTRY_URL / CTBK_REGISTRY_SECRET unset, so {fill["key"]} can\'t be indexed'
        )
    _proxy_post_retrying({'op': 'rgi_put', 'fill': fill})


def proxy_sink() -> PostRowGroupIndexSink:
    """Zero-arg sink factory (`pyrmts-engine --rgi-sink ctbk.pyramid_cascade.rgi:proxy_sink`)."""
    return PostRowGroupIndexSink(proxy_post)


def indexing_storage(storage, cfg, *, sink=None):
    """`storage`, indexing what's written per `cfg.row_group_index` (through `sink`, default the registry proxy);
    `storage` itself when the config has no `rowGroupIndex` block."""
    if cfg.row_group_index is None:
        return storage
    return IndexingStorage(storage, row_group_indexer(cfg, proxy_sink() if sink is None else sink))
