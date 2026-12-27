import { headsAt, replayLayers, type Heads, type Paths } from 'tk-replay'
import { routeGeometry, type RouteSample } from '../../query/flowRoutes'
import type { LoadedRideDay } from '../../query/useRideAnimation'
import type { Layer } from '@deck.gl/core'

const { max, round } = Math

/** One bucket's rides as tk `Paths` (seconds after `paths.from`, in the day's base), with each path's ride flags and
 *  whether it follows an inferred route. */
export interface RidePaths {
  paths: Paths
  flags: Uint8Array
  routed: Uint8Array
}

/** A bucket's rides, split: rides capped at 3h (flag bit 2) fade over their duration, so their colors change each
 *  frame; the rest keep theirs for the bucket. */
export interface RideBucket {
  steady: RidePaths
  fading: RidePaths
}

/** Fills `RidePaths` one ride at a time. */
class PathsBuilder {
  offsets = [0]
  times: number[] = []
  positions: number[] = []
  flags: number[] = []
  routed: number[] = []
  constructor(readonly from: number) {}
  add(path: readonly [number, number][], times: readonly number[], flags: number, routed: boolean) {
    for (let i = 0; i < path.length; i++) {
      this.times.push(times[i] - this.from)
      this.positions.push(path[i][0], path[i][1])
    }
    this.offsets.push(this.times.length)
    this.flags.push(flags)
    this.routed.push(routed ? 1 : 0)
  }
  build(): RidePaths {
    return {
      paths: { from: this.from, offsets: Uint32Array.from(this.offsets), times: Float32Array.from(this.times), positions: Float64Array.from(this.positions) },
      flags: Uint8Array.from(this.flags),
      routed: Uint8Array.from(this.routed),
    }
  }
}

export const BIKE_COLORS = { electric: [202, 170, 255], classic: [80, 160, 255], unknown: [160, 160, 160] } as const

export function rideRgb(flags: number, colorBy: 'bike' | 'user'): readonly [number, number, number] {
  return colorBy === 'bike'
    ? BIKE_COLORS[flags & 8 ? 'unknown' : flags & 1 ? 'electric' : 'classic']
    : flags & 16 ? [160, 160, 160] : flags & 2 ? [255, 100, 190] : [100, 220, 110]
}

/** City animation needs a bounded pair/bucket bundle before expanding beyond NJ. */
export function rideRouteOrigins(day: LoadedRideDay | undefined, bucket: number, trail: number): string[] {
  if (!day) return []
  const ids = new Set<string>()
  const { rides, stations } = day
  for (let i = 0; i < rides.starts.length; i++) {
    if (rides.starts[i] > bucket + 900 + trail || rides.starts[i] + rides.durations[i] < bucket - trail) continue
    const id = stations[rides.sources[i]].id
    if (id.startsWith('JC') || id.startsWith('HB')) ids.add(id)
  }
  return [...ids].sort()
}

/** Stable across day boundaries: carry-in retains the same absolute start. */
export function routeFraction(key: string): number {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  return (hash >>> 0) / 4294967296
}

export function pathTimes(path: [number, number][], start: number, end: number): number[] {
  const lengths = [0]
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i]
    const dx = (b[0] - a[0]) * Math.cos((a[1] + b[1]) / 2 * Math.PI / 180)
    lengths.push(lengths[i - 1] + Math.hypot(dx, b[1] - a[1]))
  }
  const total = lengths[lengths.length - 1]
  if (!(total > 0)) throw new Error('Route geometry has no length')
  return lengths.map((length) => start + (end - start) * length / total)
}

/** Geometry is held for a 15-minute clock bucket; the clock moves on the GPU. Times count from `bucket - trail`, so
 *  Float32 keeps them to well under a millisecond. */
export function ridePaths(day: LoadedRideDay, bucket: number, trail: number, routes?: RouteSample, midnight = 0): RideBucket {
  const { rides: r, stations } = day
  const from = bucket - trail
  const steady = new PathsBuilder(from)
  const fading = new PathsBuilder(from)
  const lookup = new Map(routes?.pairs.map((p) => [JSON.stringify([p.source, p.destination]), p.routes]))
  for (let i = 0; i < r.starts.length; i++) {
    const start = r.starts[i]
    const end = start + r.durations[i]
    if (start > bucket + 900 + trail || end < bucket - trail) continue
    const out = r.flags[i] & 4 ? fading : steady
    const source = stations[r.sources[i]]
    const destination = stations[r.destinations[i]]
    const a: [number, number] = [source.lng, source.lat]
    const b: [number, number] = [destination.lng, destination.lat]
    const roundTrip = r.sources[i] === r.destinations[i]
    const alternatives = lookup.get(JSON.stringify([source.id, destination.id]))
    if (!roundTrip && alternatives?.length) {
      const choice = routeFraction(JSON.stringify([midnight + start, source.id, destination.id, r.durations[i], r.flags[i]]))
      let cumulative = 0
      const route = alternatives.find((route) => { cumulative += route.weight; return choice < cumulative }) ?? alternatives[alternatives.length - 1]
      const geometry = routeGeometry(routes!, route)
      if (geometry.length) {
        const path = [a, ...geometry, b].filter((p, i, points) => !i || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1])
        out.add(path, pathTimes(path, start, end), r.flags[i], true)
        continue
      }
    }
    out.add(
      roundTrip ? [a, [a[0] + .001, a[1] + .001], b] : [a, b],
      roundTrip ? [start, start + r.durations[i] / 2, end] : [start, end],
      r.flags[i],
      false,
    )
  }
  return { steady: steady.build(), fading: fading.build() }
}

const ALPHA = 230

/** Each vertex's RGBA, from its ride's flags: the steady rides' trail colors, made once per bucket and color mode. */
export function ridePathColors({ paths: { offsets }, flags }: RidePaths, colorBy: 'bike' | 'user'): Uint8Array {
  const out = new Uint8Array(4 * offsets[offsets.length - 1])
  for (let i = 0; i < flags.length; i++) {
    const [r, g, b] = rideRgb(flags[i], colorBy)
    for (let v = offsets[i]; v < offsets[i + 1]; v++) out.set([r, g, b, ALPHA], 4 * v)
  }
  return out
}

/** A long ride's opacity at `seconds`: 1 at its start, 0 at its end. */
function fade({ from, offsets, times }: Paths, i: number, seconds: number): number {
  const start = times[offsets[i]]
  const duration = times[offsets[i + 1] - 1] - start
  return max(0, 1 - (seconds - from - start) / duration)
}

export interface RideHeads {
  steady?: Heads
  fading?: Heads
}

/**
 * The rides' trails and heads at `seconds`: `[steadyTrails, fadingTrails, steadyHeads, fadingHeads]`, so heads draw over
 * every trail. `steadyColors` is `ridePathColors(rides.steady, colorBy)`, kept while the bucket and color mode last.
 * `heads` holds the last frame's `Heads`, reused.
 */
export function movingRideLayers(rides: RideBucket, steadyColors: Uint8Array, heads: RideHeads, seconds: number, trail: number, colorBy: 'bike' | 'user') {
  const steady = heads.steady = headsAt(rides.steady.paths, seconds, heads.steady)
  const fading = heads.fading = headsAt(rides.fading.paths, seconds, heads.fading)
  const headColors = (heads: Heads, { flags }: RidePaths, alpha: (path: number) => number) => {
    const out = new Uint8Array(4 * heads.count)
    for (let k = 0; k < heads.count; k++) {
      const i = heads.paths[k]
      const [r, g, b] = rideRgb(flags[i], colorBy)
      out.set([r, g, b, alpha(i)], 4 * k)
    }
    return out
  }
  const f = rides.fading
  const fadingAlpha = (i: number) => round(ALPHA * fade(f.paths, i, seconds))
  const fadingColors = new Uint8Array(4 * f.paths.offsets[f.paths.offsets.length - 1])
  for (let i = 0; i < f.flags.length; i++) {
    const [r, g, b] = rideRgb(f.flags[i], colorBy)
    const a = fadingAlpha(i)
    for (let v = f.paths.offsets[i]; v < f.paths.offsets[i + 1]; v++) fadingColors.set([r, g, b, a], 4 * v)
  }
  const look = {
    t: seconds, trail, width: 1, radius: 4,
    trailsProps: { widthUnits: 'meters', widthMinPixels: 1.5, opacity: .8, capRounded: false, jointRounded: false },
    headsProps: { radiusUnits: 'meters', radiusMinPixels: 2, radiusMaxPixels: 5 },
  } as const
  const [steadyTrails, steadyHeads] = replayLayers({
    ...look, paths: rides.steady.paths, heads: steady, pathColors: steadyColors, headColors: headColors(steady, rides.steady, () => ALPHA),
    ids: { trails: 'moving-ride-trails', heads: 'moving-ride-heads' },
  })
  const [fadingTrails, fadingHeads] = replayLayers({
    ...look, paths: f.paths, heads: fading, pathColors: fadingColors, headColors: headColors(fading, f, fadingAlpha),
    ids: { trails: 'fading-ride-trails', heads: 'fading-ride-heads' },
  })
  let routed = 0
  for (let k = 0; k < steady.count; k++) routed += rides.steady.routed[steady.paths[k]]
  for (let k = 0; k < fading.count; k++) routed += f.routed[fading.paths[k]]
  return {
    active: steady.count + fading.count,
    routed,
    layers: [steadyTrails, fadingTrails, steadyHeads, fadingHeads] as Layer[],
  }
}
