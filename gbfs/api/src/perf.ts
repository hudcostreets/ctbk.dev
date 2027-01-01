/**
 * One `ctbk_perf` (Workers Analytics Engine) point per request on the data routes (`/api/avail`, `/api/rides`,
 * `/api/tl`): edge-cache hits and thrown errors as well as misses, so user-facing latency, cache hit rate and failures
 * are all queryable: `ctbk gbfs perf` (`ctbk/gbfs_perf.py`) reports per-route percentiles, D1 and R2 waits included.
 *
 *   blob1 route · blob2 colo serving this request · blob3 HTTP status · blob4 cache (`hit` | `miss` | `error`)
 *   blob5 bin (`bin` param, else `budget=<bin_budget>`) · blob6 error message (errors only, ≤200 chars)
 *   blob7 deploy env (`DEPLOY_ENV`: prod and dev share the dataset)
 *   double1 worker wall ms (from route entry, cache lookup included) · double2 requested span s (`to` − `from`; 0 if n/a)
 *   double3 D1 wait ms (wall time with ≥1 D1 call in flight; `io_timing.ts`) · double4 D1 calls · double5 D1 SQL ms
 *   (summed `meta.duration`) · double6 D1 rows read · double7 R2 wait ms · double8 R2 calls · double9 R2 body bytes read
 *   index route
 */

import type { IoTimes } from './io_timing';

export type PerfCache = 'hit' | 'miss' | 'error';

export interface PerfPoint {
	route: string;
	colo: string;
	status: number;
	cache: PerfCache;
	ms: number;
	url: URL;
	error?: string;
	deployEnv?: string;
	io?: IoTimes;
}

/** `to` − `from` in seconds, from ISO-8601 query params; 0 when either is absent or unparseable. */
export function spanSeconds(url: URL): number {
	const from = Date.parse(url.searchParams.get('from') ?? '');
	const to = Date.parse(url.searchParams.get('to') ?? '');
	return Number.isFinite(from) && Number.isFinite(to) ? Math.round((to - from) / 1000) : 0;
}

export function binLabel(url: URL): string {
	const bin = url.searchParams.get('bin');
	if (bin) return bin;
	const budget = url.searchParams.get('bin_budget');
	return budget ? `budget=${budget}` : '';
}

const round1 = (x: number) => Math.round(x * 10) / 10;

export function perfDataPoint({ route, colo, status, cache, ms, url, error, deployEnv, io }: PerfPoint): AnalyticsEngineDataPoint {
	const d1 = io?.d1 ?? { ms: 0, calls: 0, sqlMs: 0, rowsRead: 0 };
	const r2 = io?.r2 ?? { ms: 0, calls: 0, bytes: 0 };
	return {
		blobs: [route, colo, String(status), cache, binLabel(url), (error ?? '').slice(0, 200), deployEnv ?? ''],
		doubles: [round1(ms), spanSeconds(url), round1(d1.ms), d1.calls, round1(d1.sqlMs), d1.rowsRead, round1(r2.ms), r2.calls, r2.bytes],
		indexes: [route],
	};
}

/** The colo serving `request` (`request.cf.colo`), or '' outside Cloudflare (tests, `wrangler dev` without `cf`). */
export function requestColo(request: Request): string {
	const cf = (request as Request & { cf?: { colo?: string } }).cf;
	return cf?.colo ?? '';
}
