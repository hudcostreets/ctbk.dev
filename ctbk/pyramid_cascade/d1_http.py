"""D1 access — thin wrapper over `pyrmts.d1` (moved upstream,
ops-adoption phase 1: pyrmts `specs/pyrmts-ops-adoption.md`). ctbk
residue kept here: the `ctbk-gbfs` database-id default and the
per-registration stderr log line (the library stays silent).

Env: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (D1 edit scope),
optional `D1_DATABASE_ID` (defaults to the `ctbk-gbfs` database).
"""
from __future__ import annotations

import os
from collections.abc import Callable

from pyrmts.d1 import d1_query as _d1_query, register_shard as _register_shard
from utz import err

# `ctbk-gbfs` (gbfs/api wrangler.toml `DB` binding).
DEFAULT_DATABASE_ID = '845e34bb-d138-4076-9955-5909e30d4323'


def _db(database_id: str | None) -> str:
    return database_id or os.environ.get('D1_DATABASE_ID', DEFAULT_DATABASE_ID)


def d1_query(
    sql: str,
    params: list | None = None,
    *,
    database_id: str | None = None,
) -> list[dict]:
    """Run one statement; return its result rows. Raises on any error
    (HTTP or D1-level) — callers treat registration as must-succeed."""
    return _d1_query(sql, params, database_id=_db(database_id))


def _proxy() -> tuple[str, str] | None:
    """(url, secret) of the worker registry proxy, when configured.
    The proxy writes via the worker's D1 *binding* — the workaround for
    the 2026-07-28 D1 REST split-brain (Lambda-originated REST writes
    landing in a divergent copy; the binding stayed truthful)."""
    url = os.environ.get('CTBK_REGISTRY_URL')
    secret = os.environ.get('CTBK_REGISTRY_SECRET')
    return (url, secret) if url and secret else None


def _proxy_post(body: dict) -> dict:
    import json as _json
    import urllib.request
    url, secret = _proxy()  # type: ignore[misc]
    req = urllib.request.Request(
        f'{url}/api/registry', data=_json.dumps(body).encode(),
        headers={
            'Authorization': f'Bearer {secret}',
            'Content-Type': 'application/json',
            # CF bot-filtering 403s default urllib UAs (same lesson as the
            # parity harness).
            'User-Agent': 'ctbk-cascade-lambda/1.0',
        })
    with urllib.request.urlopen(req, timeout=60) as resp:
        import json as _j
        return _j.loads(resp.read())


def registered_keys(pyramid: str) -> set[str]:
    """All registered keys for `pyramid` — via the proxy when configured
    (consistent binding view), else D1 REST."""
    if _proxy():
        return set(_proxy_post({'op': 'existing_keys', 'pyramid': pyramid})['keys'])
    return {r['key'] for r in d1_query('SELECT key FROM pyramid_shards WHERE pyramid = ?', [pyramid])}


class ProxyShardIndex:
    """`pyrmts_engine.shard_index.ShardIndex` protocol over this module's
    proxy-aware `register_shard`/`registered_keys` — so consolidate-path
    registrations route through the worker-binding proxy when configured
    (the 2026-07-28 split-brain workaround), not upstream's direct-REST
    `D1ShardIndex`. `md5`/`n_bytes` are dropped: the `pyramid_shards`
    table doesn't carry them."""

    def __init__(self, pyramid_name: str) -> None:
        self.pyramid_name = pyramid_name

    def record_shard(self, rec) -> None:
        register_shard(
            pyramid=rec.pyramid,
            tier=rec.tier,
            shard_dur=rec.shard_dur,
            period_start_ms=rec.period_start_ms,
            period_end_ms=rec.period_end_ms,
            key=rec.key,
            written_at_ms=rec.written_at_ms,
        )

    def existing_keys(self) -> set[str]:
        return registered_keys(self.pyramid_name)


class GcRefused(RuntimeError):
    """The worker refused some `gc_delete` rows (a key outside its slot, or
    in the worker's expected cover): the GC planned against another ladder."""


class ProxyGcRegistry:
    """`pyrmts_ops.gc.GcRegistry` over the api worker's registry proxy
    (`gc_rows` / `gc_delete` ops, `gbfs/api/src/registry_gc.ts`), so the GC
    reads and deletes through the D1 binding rather than the REST path that
    diverged on 2026-07-28 (`D1GcRegistry`).

    `rows` pages through the pyramid's rows and remembers each key's slot;
    `delete_keys` deletes each row by slot + exact key, so only keys from the
    last `rows` read are accepted. Every batch is sent even if one is refused;
    refusals then raise `GcRefused`. `post` sends one op (default: the
    `CTBK_REGISTRY_URL` proxy, retried)."""

    def __init__(
        self,
        pyramid_name: str,
        *,
        post: Callable[[dict], dict] | None = None,
        page: int = 5000,
        batch: int = 100,
    ) -> None:
        self.pyramid_name = pyramid_name
        self.post = post or _proxy_post_retrying
        self.page = page
        self.batch = batch
        self._slots: dict[str, tuple[str, str, int]] = {}
        self.deleted: list[str] = []
        self.missing: list[str] = []
        self.refused: list[dict] = []

    def rows(self, pyramid_name: str) -> list[dict]:
        if pyramid_name != self.pyramid_name:
            raise ValueError(f'ProxyGcRegistry({self.pyramid_name!r}) asked for {pyramid_name!r}')
        out: list[dict] = []
        after = None
        while True:
            body = {'op': 'gc_rows', 'pyramid': pyramid_name, 'limit': self.page}
            if after is not None:
                body['after'] = after
            r = self.post(body)
            out.extend(r['rows'])
            after = r['next']
            if after is None:
                break
        self._slots = {row['key']: (row['tier'], row['shard_dur'], row['period_start']) for row in out}
        return out

    def delete_keys(self, keys: list[str]) -> None:
        unknown = [k for k in keys if k not in self._slots]
        if unknown:
            raise ValueError(f'delete_keys: {len(unknown)} key(s) not in the last rows() read, e.g. {unknown[0]!r}')
        for i in range(0, len(keys), self.batch):
            chunk = keys[i:i + self.batch]
            r = self.post({'op': 'gc_delete', 'pyramid': self.pyramid_name, 'rows': [
                dict(zip(('tier', 'shard_dur', 'period_start'), self._slots[k]), key=k) for k in chunk
            ]})
            self.deleted += r['deleted']
            self.missing += r['missing']
            self.refused += r['refused']
        err(f'gc: registry deleted {len(self.deleted)}, missing {len(self.missing)}, refused {len(self.refused)} ({self.pyramid_name}, via proxy)')
        if self.refused:
            raise GcRefused(f'{len(self.refused)} row(s) refused, e.g. {self.refused[0]}')


def _proxy_post_retrying(body: dict, attempts: int = 4) -> dict:
    """`_proxy_post`, retried with backoff on network errors, 5xx, 429 and
    the CF edge's bot-scoring 403s. The GC ops are idempotent."""
    import time
    from urllib.error import HTTPError, URLError
    for attempt in range(attempts):
        try:
            return _proxy_post(body)
        except HTTPError as e:
            if e.code not in (403, 429, 500, 502, 503) or attempt == attempts - 1:
                raise
            err(f'  registry {body.get("op")}: HTTP {e.code}, retrying ({attempt + 1}/{attempts - 1})')
        except (URLError, TimeoutError, ConnectionResetError) as e:
            if attempt == attempts - 1:
                raise
            err(f'  registry {body.get("op")}: {type(e).__name__}, retrying ({attempt + 1}/{attempts - 1})')
        time.sleep(2 ** attempt)
    raise AssertionError('unreachable')


D1_MAX_PARAMS = 100


def register_rows(rows: list[dict], batch_size: int = 40) -> None:
    """INSERT OR REPLACE `pyramid_shards` rows (dicts with `pyramid`, `tier`,
    `shard_dur`, `period_start`, `period_end`, `key`, `written_at`), in
    batches — via the worker registry proxy when configured (one `register`
    op per batch), else D1 REST. Within a batch, a later row for the same
    slot (the PK) wins."""
    cols = ('pyramid', 'tier', 'shard_dur', 'period_start', 'period_end', 'key', 'written_at')
    if not _proxy():
        # D1 REST binds ≤100 parameters per statement.
        batch_size = min(batch_size, D1_MAX_PARAMS // len(cols))
    for i in range(0, len(rows), batch_size):
        chunk = [{c: r[c] for c in cols} for r in rows[i:i + batch_size]]
        if _proxy():
            _proxy_post({'op': 'register', 'rows': chunk})
        else:
            placeholders = ', '.join(['(?, ?, ?, ?, ?, ?, ?)'] * len(chunk))
            d1_query(
                f'INSERT OR REPLACE INTO pyramid_shards ({", ".join(cols)}) VALUES {placeholders}',
                [r[c] for r in chunk for c in cols],
            )
        err(f'  d1: registered {i + len(chunk)}/{len(rows)} via {"proxy" if _proxy() else "rest"}')


def register_shard(
    *,
    pyramid: str,
    tier: str,
    shard_dur: str,
    period_start_ms: int,
    period_end_ms: int,
    key: str,
    written_at_ms: int,
) -> None:
    """INSERT OR REPLACE one row into `pyramid_shards` — same shape the
    CFW cascade and `emit_d1_insert_sql` write. Routed via the worker
    registry proxy when configured (see `_proxy`)."""
    if _proxy():
        _proxy_post({'op': 'register', 'rows': [{
            'pyramid': pyramid, 'tier': tier, 'shard_dur': shard_dur,
            'period_start': period_start_ms, 'period_end': period_end_ms,
            'key': key, 'written_at': written_at_ms,
        }]})
    else:
        _register_shard(
            pyramid=pyramid,
            tier=tier,
            shard_dur=shard_dur,
            period_start_ms=period_start_ms,
            period_end_ms=period_end_ms,
            key=key,
            written_at_ms=written_at_ms,
            database_id=_db(None),
        )
    err(f'  d1: registered {key} via {"proxy" if _proxy() else "rest"}')
