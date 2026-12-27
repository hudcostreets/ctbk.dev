# Adopt `tk-replay` for the ride animation, and export movies in the browser

## Done (ctbk, 2026-12-27): Part 1

Every tk package is pinned at dist `5e70c89` (tk `1ee602f`), which adds `useReplayClock`'s `tRef` and documents the two points below. Part 2 is `specs/tk-movie.md`, not started.

- **Paths.** `ridePaths` returns `{ steady, fading }`. Each is `{ paths, flags, routed }`: a tk `Paths` from `bucket - trail`, with one flags byte and one routed byte per path. Rides with flag bit 2 go in `fading`. The selection, the route choice, `pathTimes` and the round-trip loops are unchanged. `rideHead` is gone; `headsAt` reuses last frame's `Heads`, held in a ref, and the memo keys on the moment.
- **Layers.** `movingRideLayers(rides, steadyColors, heads, seconds, trail, colorBy)` returns `[steadyTrails, fadingTrails, steadyHeads, fadingHeads]`, with the `replayLayers` options above. `ridePathColors` is memoized per bucket and color mode. The fading rides' trail and head colors are rebuilt each frame. `_pathType` is left at tk's `'open'`: `null` changed no frame for the better.
- **The clock.** `useReplayClock` replaces ctbk's rAF driver. It returns `[t, setT, tRef]`:
  - ctbk's synchronous reads (`commitT`, play, pause and step, `tDay`, `editLinked`) use `tRef.current`;
  - every write goes through `setT` (the scrubber, the bin effect, the movie seek);
  - `next` ends at `iEnd`, `loop` is `iStart` with loop on, and `onEnd` sets `t` to `iEnd`, pauses and writes `t` to the URL;
  - `ready` is a function that reads `clockReady` / `readyRef` each frame.

  At first only `advance` was taken: `useReplayClock` owned `t` with no way to read it synchronously, which tk added in `1ee602f`. One more effect of the 100 ms cap: a frame slower than 100 ms counts as 100 ms, so heavy frames slow playback down instead of skipping ahead. In headless Chromium with SwiftShader, 2 s at `sp=8` moved 12–13 frames. Movie exports aren't affected, since they seek.
- **Movie seek.** `useMovieSeek`, with `ready(t)` as above. `GLMap`'s `onAfterRender` now passes the layers deck drew, recorded where `DeckOverlay` hands them to the overlay. `Timelapse` reports `onFrame(t)` only when those are the layers its last ready render made for `t`, and `null` otherwise. Two cases needed handling:
  - A frame's layers can be the very objects drawn while its data loaded (e.g. waiting on the movie's totals). deck doesn't draw unchanged layers again, so when they become ready and are already drawn, the layout effect calls `onFrame(t)` itself. Otherwise the deck stage would wait out its timeout.
  - The map mounting sets state, so a render reruns tk's map-stage check.

  tk took this case into `useMovieSeek`'s README and `onFrame`'s JSDoc as the rule, rather than changing the API: identity breaks for sites that make new layer objects each render.

  The pre-stages use tk's `stage`. `query/movieCapture.ts` and its test are gone. Errors read `Frame <i>: Seek to <tt>: <stage> timed out after …` and `Frame <i>: totals data timed out after …`; nothing parses them.

### Checked

- **Frames, before and after.** Movie-mode frames 0, 225, …, 1575 and 1799 of `/timelapse?anim=1&mv=1&b=1m&d=250610-250610&t=250610T1800&len=60`, with and without `flow=routes`, plus four frames with `clr=user`. Captured with `__tl.seek(i)` in headless Chromium with SwiftShader, at 1080×1080; the "before" frames repeat byte for byte across runs.
  - Ride counts match in every frame.
  - The images differ in 36–5,000 pixels a frame (of 1.17M), nearly all by 1–2 levels. Up to about 60 a frame differ by more than 32, all single pixels at the edge of a trail or dot. That fits the times now being Float32 seconds after the bucket's start instead of seconds of the day.
  - No difference shows at round-trip loops or long rides.
- **Playback** (Playwright, headless Chromium), with `advance` and again with `useReplayClock`: play and pause write `t`; next and previous step a minute; the scrubber seeks; loop wraps 23:55 → 00:0x; without loop it stops at 23:59 and writes `t`.
- **The background tab:** a 30 s gap between frames (Playwright's fake clock) moves 1 frame at `sp=8`. The old clock moved 240.
- **Movie frames with `useReplayClock`** are byte-identical to those with `advance`, all 18.
- **e2e flakes:** in three full runs on the final code, the movie-capture test in `timelapse.spec.ts` timed out twice at its 30 s test timeout, waiting for the first seek. Before these changes it passed every full run. It passed 12 of 12 repeated four at a time, and 66 of 66 in a run of the map-heavy specs (`timelapse`, `ride-animation`, `movie-studio`, `station-map-gl`, `page-previews`) three times over, at a load average of 14.5. The rest were one-offs: `movie-studio`, during a Vite dependency reload; the movie-length text box test, which then passed 8 of 8; and `page-previews`, as before these changes.
- **Tests:** unit tests for the `Paths` layout, per-vertex colors, layer order, active and routed counts, and the fade (alpha 115 halfway through a 3 h ride). `pnpm tc`, 246 unit tests, 100 e2e tests, and the build specs (Home's initial JS unchanged, 373.7 KB) pass.
- **Not checked:** the user's real Chrome. The HCCSx window doesn't render for the extension here, so every browser check above ran in Playwright.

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
