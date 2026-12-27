/**
 * One `ctbk_perf` (Workers Analytics Engine) point per request on the data routes (`/api/avail-v3`, `/api/rides`,
 * `/api/tl`): edge-cache hits and thrown errors as well as misses, so user-facing latency, cache hit rate and failures
 * are all queryable (`tmp/perf/ae_sql.py`-style SQL over the dataset).
 *
 *   blob1 route · blob2 colo serving this request · blob3 HTTP status · blob4 cache (`hit` | `miss` | `error`)
 *   blob5 bin (`bin` param, else `budget=<bin_budget>`) · blob6 error message (errors only, ≤200 chars)
 *   blob7 deploy env (`DEPLOY_ENV`: prod and dev share the dataset)
 *   double1 worker wall ms (from route entry, cache lookup included) · double2 requested span s (`to` − `from`; 0 if n/a)
 *   index route
 */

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

export function perfDataPoint({ route, colo, status, cache, ms, url, error, deployEnv }: PerfPoint): AnalyticsEngineDataPoint {
	return {
		blobs: [route, colo, String(status), cache, binLabel(url), (error ?? '').slice(0, 200), deployEnv ?? ''],
		doubles: [Math.round(ms * 10) / 10, spanSeconds(url)],
		indexes: [route],
	};
}

/** The colo serving `request` (`request.cf.colo`), or '' outside Cloudflare (tests, `wrangler dev` without `cf`). */
export function requestColo(request: Request): string {
	const cf = (request as Request & { cf?: { colo?: string } }).cf;
	return cf?.colo ?? '';
}
