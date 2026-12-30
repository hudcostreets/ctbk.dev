"""Index ctbk's shards when they're written (pyrmts `specs/done/write-time-row-group-index.md`).

A writer whose pyramid storage comes from `indexing_storage` indexes every shard it puts, before registering it, when
its footer is at least the config's `rowGroupIndex.indexMinFooterBytes`, or when `should_index` picks it. The fill goes
to the api worker's `rgi_put` registry op (its D1 binding; laptop and CI D1 tokens are read-only). Serving refuses an
unindexed footer over `rowGroupIndex.maxFooterBytes` (the api's `MAX_FOOTER_BYTES`, `gbfs/api/src/rg_index.ts`)."""
from __future__ import annotations

import re

from pyrmts import IndexingStorage, PostRowGroupIndexSink, RowGroupIndexer

# The api's read-side fill floor exempts the same shards (`minIndexRgs`); `gbfs/api/src/fixtures/rgi-policy-cases.json`
# holds both to the same keys.
AVAIL_DAY_RUNG = re.compile(r'^avail-v6/[^/]+/\d+d/')


def should_index(key: str, footer_bytes: int) -> bool:
    """Index smaller footers too for shards read often and rewritten rarely: rides shards (rewritten monthly at
    most), and `avail-v6` tiles of a day or longer (written once their period closes, then only by a repair)."""
    return key.startswith('rides/') or AVAIL_DAY_RUNG.match(key) is not None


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
    rgi = cfg.row_group_index
    if rgi is None:
        return storage
    return IndexingStorage(storage, RowGroupIndexer(
        proxy_sink() if sink is None else sink,
        stats_cols=rgi.statsCols,
        index_min_footer_bytes=rgi.indexMinFooterBytes,
        should_index=should_index,
        **({} if rgi.fillChunkBytes is None else {'fill_chunk_bytes': rgi.fillChunkBytes}),
    ))
