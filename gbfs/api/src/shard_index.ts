/**
 * The `pyramid_shards` / `pyramid_watermarks` index for one request, with watermarks cached across requests.
 *
 * pyrmts' `CachedShardIndex` caches watermarks for 60s, with in-flight dedupe, around an index built on one D1
 * binding. Built once per isolate, it kept the first request's binding, so every later request's queries (its
 * per-request `listShards` above all) ran on that request's binding. Under `tk-cfw`'s meter, each request gets its
 * own counted binding, and those reads would be charged to the first request. Here the cache is per isolate and
 * the binding per call: each query runs on the binding of the request that made it. A request that finds a fresh
 * or in-flight entry reads nothing; the one whose query fills it is charged for it.
 */
import type { ShardIndex } from 'pyrmts';
import { D1ShardIndex } from 'pyrmts-cfw';

export const WATERMARK_TTL_MS = 60_000;

const watermarks = new Map<string, { value: Promise<Map<string, Date>>; expiresAt: number }>();

export function shardIndex(db: D1Database, { ttlMs = WATERMARK_TTL_MS, now = Date.now }: { ttlMs?: number; now?: () => number } = {}): ShardIndex {
	const d1 = new D1ShardIndex(db);
	return {
		getWatermarks(pyramidName) {
			const hit = watermarks.get(pyramidName);
			if (hit !== undefined && now() < hit.expiresAt) return hit.value;
			// Cached while in flight, so concurrent requests share one query; a failure isn't cached.
			const value = d1.getWatermarks(pyramidName);
			watermarks.set(pyramidName, { value, expiresAt: Infinity });
			value.then(
				() => {
					if (watermarks.get(pyramidName)?.value === value) watermarks.set(pyramidName, { value, expiresAt: now() + ttlMs });
				},
				() => {
					if (watermarks.get(pyramidName)?.value === value) watermarks.delete(pyramidName);
				},
			);
			return value;
		},
		listShards: (pyramidName, filter) => d1.listShards(pyramidName, filter),
		async recordShard(input) {
			await d1.recordShard(input);
			watermarks.delete(input.pyramidName);
		},
	};
}

/** For tests: forget every cached watermark. */
export function clearWatermarks(): void {
	watermarks.clear();
}
