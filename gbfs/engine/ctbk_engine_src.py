"""Source factories for `pyrmts-engine build -x` (Batch derived image).

The base-image default is `WideShardSource` on `tier.shards[0]` — the
smallest rung, which the GC sweep doesn't retain. ctbk's durable base
rung is `/1m@2d` (the Lambda-cascade max rung), so builds must pin it
explicitly.
"""
from pyrmts_engine import WideShardSource


def avail_1m_2d(pyramid, filter):
    return WideShardSource(pyramid, tier_name='1m', shard_dur='2d', filter=filter)


def _vocab_chains(pyramid) -> dict[str, list[str]]:
    """Station UUID → key rows: frozen ragged vocabulary (bundled
    `station-vocab.json`) ancestor cells + the `s:<short_name>` identity
    key, expanded from the station registry (`station-luc.json`, read
    through the pyramid's storage — only its stable identity fields;
    mirrors `lambda_exec._vocab_chains`)."""
    import json
    from pathlib import Path
    from ctbk_vocab import load_vocab, station_chain
    vocab = load_vocab(Path(__file__).parent / 'station-vocab.json')
    data = json.loads(pyramid.storage.get('station-luc.json'))
    chains = {}
    for uuid, short_name in data['by_uuid'].items():
        e = data['by_short_name'].get(short_name)
        if not e:
            continue
        chains[uuid] = station_chain(e['lat'], e['lng'], short_name, vocab)
    return chains


def avail_daily_status(pyramid, filter):
    """Raw-ingest source for the avail-v6 LU-attributed regen (pyrmts
    `specs/engine-raw-ingest.md`): daily status parquets → every rung
    including `/1m`. Chains per `_vocab_chains`."""
    from ctbk_raw_source import DailyStatusSource
    if filter:
        raise ValueError(f'avail_daily_status: no filter dims supported, got {filter!r}')
    return DailyStatusSource(pyramid, _vocab_chains(pyramid))


def smg_daily(pyramid, filter):
    """Raw-ingest source for the `smg-v1` station-minute state histograms
    (`specs/avail-smg-pyramid.md`): per-day `gbfs/smg/<day>.parquet`
    (station, minute, state, state_ff) → every rung. Same chains as
    `avail_daily_status`."""
    from ctbk_smg_source import SmgDailySource
    if filter:
        raise ValueError(f'smg_daily: no filter dims supported, got {filter!r}')
    return SmgDailySource(pyramid, _vocab_chains(pyramid))


def normalized_io(storage, prefix: str = 'normalized'):
    """The rides source's view of the monthly tiles under `prefix/`: the
    months present (`<prefix>/<YYYYMM>.parquet`), and a fetch that maps a
    tile's `normalized/<YM>.parquet` key onto `prefix`."""
    prefix = prefix.rstrip('/')
    available = set()
    for key in storage.list(f'{prefix}/'):
        name = key.removeprefix(f'{prefix}/')
        if len(name) == 14 and name.endswith('.parquet') and name[:6].isdigit():
            available.add(name[:6])

    def fetch(key: str) -> bytes | None:
        return storage.get(f"{prefix}/{key.removeprefix('normalized/')}")

    return available, fetch


def _rides(pyramid, filter, anchor: str, identity_only: bool = False):
    """`specs/rides-v5.md`: monthly normalized parquets (`normalized/<YM>.parquet`
    in the pyramid's own R2 bucket — plain-key copies of the DVX blobs,
    `ctbk gbfs normalized-mirror`) → every rung.
    Chains = frozen vocab + `s:<short_name>` (as `avail_daily_status`),
    keyed by canonical short_name (registry ∪ unregistered canonicals at
    their `geo` position, `station_positions`); the id-map + geo fallback
    assets are baked into the image. Dims + metrics follow the pyramid
    config; `identity_only` (the `rides-tl-*` transposes,
    `specs/timelapse-map.md`) emits only each ride's raw `s:<sid>` leaf —
    no vocab-chain cells.

    Candidate builds (`specs/station-id-trailing-zero.md` §Candidate rollout)
    read elsewhere via container env: `CTBK_NORMALIZED_PREFIX` (default
    `normalized`; tiles keep their `normalized/<YM>.parquet` identity, only
    the bytes come from `<prefix>/<YM>.parquet`) and `CTBK_STATION_LUC_KEY`
    (default `station-luc.json`)."""
    import json
    import os
    from pathlib import Path

    from ctbk_rides_source import MonthlyRidesSource, station_positions
    from ctbk_vocab import load_vocab, station_chain

    if filter:
        raise ValueError(f'rides source: no filter dims supported, got {filter!r}')
    here = Path(__file__).parent
    vocab = load_vocab(here / 'station-vocab.json')
    luc = json.loads(pyramid.storage.get(os.environ.get('CTBK_STATION_LUC_KEY') or 'station-luc.json'))
    idm = json.loads((here / 'station-id-map.json').read_text())
    merged = luc.get('merged', {})
    canonical = {sid: merged.get(canon, canon) for sid, canon in idm.items()}
    geo = {
        sid: (lat, lng)
        for sid, (lat, lng) in json.loads((here / 'station-geo.json').read_text()).items()
    }
    registry = {sn: (e['lat'], e['lng']) for sn, e in luc['by_short_name'].items()}
    chains = {
        short_name: station_chain(lat, lng, short_name, vocab)
        for short_name, (lat, lng) in station_positions(registry, canonical, geo).items()
    }

    available, fetch = normalized_io(pyramid.storage, os.environ.get('CTBK_NORMALIZED_PREFIX') or 'normalized')

    return MonthlyRidesSource(
        pyramid, anchor,
        chains=chains, canonical=canonical, geo=geo,
        vocab_cells=frozenset(vocab),
        available_months=available,
        fetch_fn=fetch,
        identity_only=identity_only,
    )


def rides_start(pyramid, filter):
    return _rides(pyramid, filter, 'start')


def rides_end(pyramid, filter):
    return _rides(pyramid, filter, 'end')


def rides_tl_start(pyramid, filter):
    """`rides-tl-start` (`specs/timelapse-map.md`): identity-only,
    `cell`-dim-only, `count`-only time-first transpose of `rides_start`."""
    return _rides(pyramid, filter, 'start', identity_only=True)


def rides_tl_end(pyramid, filter):
    """`rides-tl-end`: as `rides_tl_start`, for the end anchor."""
    return _rides(pyramid, filter, 'end', identity_only=True)


def rgi_sink():
    """Row-group index sink for the shards a build writes (`pyrmts-engine
    --rgi-sink`; the image sets `PYRMTS_RGI_SINK=ctbk_engine_src:rgi_sink`):
    POSTs each fill to the api worker's `rgi_put` op, as
    `ctbk/pyramid_cascade/rgi.py`'s `proxy_post` does (this flat module can't
    import the ctbk package). `CTBK_REGISTRY_URL` comes from the image,
    `CTBK_REGISTRY_SECRET` from the job definition's Secrets Manager ref; a
    build without them fails here, before writing anything."""
    import json
    import os
    import time
    import urllib.request
    from urllib.error import HTTPError, URLError

    from pyrmts import PostRowGroupIndexSink

    missing = [k for k in ('CTBK_REGISTRY_URL', 'CTBK_REGISTRY_SECRET') if not os.environ.get(k)]
    if missing:
        raise RuntimeError(f'rgi_sink: {", ".join(missing)} unset; written shards can\'t be indexed')
    url, secret = os.environ['CTBK_REGISTRY_URL'], os.environ['CTBK_REGISTRY_SECRET']

    def post(fill: dict) -> dict:
        body = json.dumps({'op': 'rgi_put', 'fill': fill}).encode()
        for attempt in range(4):
            if attempt:
                time.sleep(2 ** attempt)
            req = urllib.request.Request(f'{url}/api/registry', data=body, headers={
                'Authorization': f'Bearer {secret}',
                'Content-Type': 'application/json',
                # CF bot-filtering 403s default urllib UAs.
                'User-Agent': 'ctbk-engine/1.0',
            })
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    return json.loads(resp.read())
            except HTTPError as e:
                if e.code not in (403, 429, 500, 502, 503) or attempt == 3:
                    raise
            except (URLError, TimeoutError, ConnectionResetError):
                if attempt == 3:
                    raise
        raise AssertionError('unreachable')

    return PostRowGroupIndexSink(post)
