# Adopt `tk-replay` for the ride animation, and export movies in the browser

From tk's session, 2026-12-27. tk-replay holds what njt's bus replay and ctbk's ride animation share:
- typed-array paths and their heads at a moment;
- the trail and head layers;
- a rAF clock;
- the staged movie seek, which came from ctbk's `captureStage`;
- recording a video in the visitor's browser.

njt runs on it as of njt `3a7f8e5`. Its frames matched the old code's, except for one pixel of GPU noise. Read tk-replay's README (`js/packages/tk-replay/README.md` in hudcostreets/tk) first, and tk's `specs/done/replay.md` for where each piece came from.

Survey done against `h/main` at `b1e6e842`; local `main` is 58 commits behind it.

## Pin

Pin every tk package at dist `9a03fd0` (tk `955b9eb`), one commit for all, moving ctbk's `tk-cfw` and `tk-tooltip` from `c34f433` with them. Once on it, drop ctbk's own touch pin hints: tk-tooltip's defaults under `(pointer: coarse)` now say "tap".

```
"tk-replay": "github:hudcostreets/tk#9a03fd05bbbe854ea368dc5a9223fc6b3f965ca0&path:/js/packages/tk-replay"
```

This supersedes the pins in the four other tk specs waiting here: `tk-tooltip.md`, `tk-toggle.md`, `tk-multi-select.md` and `tk-rows-read.md` say `f61e2c3` or `7792415`. Whichever lands first sets the pin, and the rest follow it.

Peers: `@deck.gl/core`, `@deck.gl/geo-layers` and `@deck.gl/layers` at `^9.4.0`, and react 18 or 19. ctbk has them all. Recording moved to `tk-movie` (see `specs/tk-movie.md`), so tk-replay has no dependencies of its own.

## Part 1: the ride animation on tk-replay

### Paths (`rideLayers.ts`)

- **What stays:** `ridePaths` keeps its selection: rides overlapping `[bucket - trail, bucket + 900 + trail]`, the OSRM alternative picked by `routeFraction`, `pathTimes`, and the 3-vertex round-trip loops.
- **What changes:** its output is a tk `Paths` instead of `MovingRide[]`, plus a `flags: Uint8Array` with one entry per path.
  - Either `toPaths(from, vertices)` with `Vertex = [t, lon, lat]`, or fill the typed arrays directly: `offsets`, `times` (Float32, relative to `from`) and `positions` (Float64, lon/lat interleaved).
  - Take `from = bucket - trail`, so Float32 times stay small.
  - The 15-minute buckets stay: they're what keeps a day's 100k+ rides off the GPU at once.
- **Removed:** `rideHead` goes; `headsAt(paths, seconds, heads)` does its job, writing into the same arrays each frame.
  - Pass the previous `Heads` back in to reuse them. The object's identity doesn't change, so key memos on `seconds`, not on the heads.
  - Leave `hold` at 0 and `vehicles` unset: rides don't pause.

### Layers

`replayLayers` returns `[trails, heads]` (a `TripsLayer` and a `ScatterplotLayer`) on binary data. Per-vertex trail colors are cached per `(paths, pathColors)` pair, so a color array made once per bucket and color mode costs nothing per frame.

What ctbk's layers set today, as `replayLayers` options:

```ts
replayLayers({
  paths, heads, t: seconds, trail, pathColors, headColors,
  width: 1, radius: 4,
  ids: { trails: 'moving-ride-trails', heads: 'moving-ride-heads' },
  trailsProps: { widthUnits: 'meters', widthMinPixels: 1.5, opacity: .8, capRounded: false, jointRounded: false },
  headsProps: { radiusUnits: 'meters', radiusMinPixels: 2, radiusMaxPixels: 5 },
})
```

`trailsProps` and `headsProps` (tk `7276563`, added for this) are applied last. The above undoes tk's defaults: pixel units, rounded caps and joints. That keeps ctbk's look. If frames differ at round-trip loops, add `_pathType: null` to `trailsProps`: tk sets `'open'`, while deck's default checks each path for a loop.

**The long-ride fade.** Flag bit 2 (`& 4`) marks a ride capped at 3 h. Its trail and head fade over the ride: `alpha = 230 × max(0, 1 − (seconds − start) / duration)`. That changes each frame, ride by ride, which per-vertex colors made once can't do. Changing them once per day instead would change the look. So:
- **Steady rides** (no bit 2) go in one `Paths` per bucket, with `pathColors` and `headColors` at alpha 230. Build `pathColors` once per bucket and color mode, and `headColors` per frame from `heads.paths` (`4 × heads.count` bytes).
- **Fading rides** go in a second, small `Paths` per bucket: about 0.09% of rides, a handful per bucket. Its `pathColors` and `headColors` are rebuilt each frame. ids: `fading-ride-trails`, `fading-ride-heads`.
- **Order** them `[steadyTrails, fadingTrails, steadyHeads, fadingHeads]`, so heads stay above every trail, as now. Within the trails, the fading ones now draw after the steady ones, not in start order: a difference only where a long ride crosses another.
- **Colors** come from `rideRgb(flags[i], colorBy)`, unchanged.

The `active` and `routed` counts come from `heads.count`, and from `heads.paths` against a per-path `routed` array.

### The clock (`useTimelapse.ts:336–363`)

The rAF driver steps by unbounded `dt`. A tab in the background gets no frames, so on return `t` jumps by `sp × (seconds away)`, usually to the end or round a loop. tk's `advance(t, dtMs, rate, next)` caps a frame at 100 ms (`MAX_FRAME_MS`). At least, step with it:

```ts
let next = advance(tRef.current, now - last, sp)
```

The rest of the driver stays as it is.

`useReplayClock({ start, rate: sp, playing, ready: () => clockReady ? clockReady.current : readyRef.current, next: t => t < iEnd ? t : null, loop: loop ? iStart : undefined, onEnd })` would replace the whole effect. Its `onEnd` would `setPlaying(false)` and commit `iEnd` to the URL.
- It owns `t`: it returns `[t, seek]`, and `seek` replaces the `tRef.current = …; setT(…)` pairs in `commitT`, `step` and the movie seek.
- `ready` may be an inline function. Only `false` stops the loop (tk `909d793`).

Take it if `tRef`'s other readers make the swap clean; otherwise `advance` alone gets the tab fix.

### Movie seek (`Timelapse.tsx:150–217`)

`useMovieSeek({ on: mv, setT, ready, map })` is ctbk's staged seek: data, deck draw, map mount, map idle.
- It calls `setT` itself.
- It rejects with the stuck stage and a diagnostic.
- Seeks run one at a time, in order.
- The map stage listens for `idle` before checking.

What stays in ctbk:
- **`__tl.seek(i)` by frame index.** It maps `i` to `tt = captureStart + grid.offset(i)` and keeps `data-tl-frame`, which render-timelapse and MovieStudio read.
- **The pre-stages.** `totals data` and, outside `anim`, `station data` run before the seek. Use tk's exported `stage(label, run, diagnostic)`, which is `captureStage`, so the messages and timeouts match.
- **`ready(t)`:** `rendered.current.t === t && rendered.current.ready`, from the layout effect that sets it. The hook checks `ready` after each render and on each `onFrame`.
- **`onFrame(t)`** replaces the layer-identity check: deck's `onAfterRender` calls `movie.onFrame(drawnT.current)`. `drawnT` is the `shown` that the layers given to the overlay were made for. Set it where `GLMap` sets the overlay's `layers`; a `layersT` prop beside `layers` works. That's tighter than `layersRef`, which is assigned during render, before the overlay has the layers.
- **The outer chain** around the pre-stages plus `movie.seek`, so frame *i + 1*'s fetches don't start before frame *i* is drawn.

Error messages become `Seek to <tt>: <stage> timed out after …: {…}` for tk's stages. Wrap them with the frame index if anything reads `Frame <i>:`.

## Part 2: moved

Export in the browser, and the hosted pipeline, are now `specs/tk-movie.md`. Recording moved from `tk-replay/record` to a new tk package, `tk-movie`, with one movie-mode contract every exporter shares.

## Acceptance

- **Part 1:** render-timelapse frames of `/timelapse?anim=1&mv=1&b=1m&d=250610-250610&t=250610T1800&len=60`, with and without `flow=routes`, before and after. They match, apart from:
  - the tab-clamp fix, which doesn't show in movie mode;
  - noted overlaps of long rides.

  List any other difference with a crop. njt's `scripts/movie.mjs` takes a directory and writes PNG frames, for comparing byte for byte. render-timelapse can do the same.
- **In Chrome:**
  - play, pause, loop, step and seek on `/timelapse?anim=1…`;
  - switch tabs for 30 s while it plays: on return it carries on from about where it was;
  - color by bike and by user;
  - a long ride fades.
