/**
 * GBFS API — Cloudflare Worker serving station availability queries.
 *
 * Endpoints:
 *   GET /api/stations/:id/today        — today's availability rows for one station
 *   GET /api/stations/:id/range?date=YYYY-MM-DD  — one specific day's rows
 *   GET /api/stations/:id/range?from=&to=[&since=] — arbitrary window (unix seconds);
 *                                                    `since` filters by polled_at for
 *                                                    incremental polling.
 *   GET /api/query?kind=&station=|region=&from=&to=&(bin=|targetPxPerBin=&plotWidth=)
 *                                      — unified multi-scale time-series query
 *                                        (trips + availability). See planQuery() below.
 *   GET /api/totals?kind=&metric=&from=&to=&scope=[&dims=][&filter.short_name=]
 *                  [&filter.region=][&filter.side=]
 *                                      — windowed totals for monoid-aggregable
 *                                        metrics. trips path implemented; availability
 *                                        returns 501 pending histogram-schema EDA.
 *                                        See ./totals.ts.
 *   GET /api/rides?station=&from=&to=&page=&pageSize=&sortBy=&sortDir=
 *                  [&counterpart=&side=]
 *                                      — paginated raw-rides table per station
 *                                        (reads `trips/stations/<short_name>.parquet`).
 *   GET /health                         — sanity check
 *
 * Availability time-series is served from R2:
 *   - Today / current UTC date  → hourly h1 shards (`gbfs/avail/h1/<date>/<HH>.parquet`)
 *                                 + per-minute WAL JSONs for the still-incomplete current hour
 *   - Older dates                → per-station monthly parquet (`gbfs/stations/<uuid>/<yyyymm>.parquet`)
 *                                 produced by the daily GHA compaction
 *
 * D1 is used only for the `stations` metadata table (short_name → uuid lookups,
 * capacity, slug, etc.), not for the per-minute volume. See `specs/gbfs-r2-only.md`.
 */

interface Env extends ServeEnv {
	DB: D1Database;
	R2: R2Bucket;
	CORS_ORIGIN: string;
	R2_BUCKET_NAME: string;
	R2_PUBLIC_BASE_URL: string;
	R2_S3_ENDPOINT: string;
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;
	/** Optional — when present, the scheduled handler posts threshold-breach
	 *  alerts to Slack (`#ctbk-bot`). Absent ⇒ alerts disabled. */
	SLACK_BOT_TOKEN?: string;
	/** Bearer secret for `POST /api/registry` (shard-registration proxy:
	 *  the cascade Lambdas write D1 through this worker's *binding*
	 *  because the CF D1 REST API exhibited split-brain routing on
	 *  2026-07-28 — Lambda-originated writes landing in a divergent copy.
	 *  The binding has been consistently truthful throughout). Absent ⇒
	 *  route disabled. */
	REGISTRY_SECRET?: string;
	/** Workers Analytics Engine dataset `ctbk_perf` (`wrangler.toml`
	 *  `[[analytics_engine_datasets]]`): one point per data-route request,
	 *  hits and errors included; layout in `perf.ts`. Queryable via the AE
	 *  SQL API. */
	PERF?: AnalyticsEngineDataset;
	/** Deploy stamp, set by `gbfs/deploy.sh` (`--var`): the commit this
	 *  bundle was built from, whether its tree was dirty, when it shipped,
	 *  and which wrangler env. Served at `/api/version`. */
	GIT_SHA?: string;
	GIT_DIRTY?: string;
	DEPLOYED_AT?: string;
	DEPLOY_ENV?: string;
	/** Folded into the `/api/rides*` + `/api/tl` edge-cache keys; bump to
	 *  rotate every cached rides response after a data cutover. */
	RIDES_CACHE_GEN?: string;
	/** `/api/tl` (`tl.ts`): R2 prefix of the time-first rides pyramids
	 *  (`{prefix}/{start,end}/…`; default `rides-tl`). Part of the edge-cache
	 *  key, so flipping it rotates cached chunks. */
	TL_PREFIX?: string;
	/** `/api/tl`: `1` once the `rides-tl` pyramids hold materialized `c:`
	 *  rollups (`pyrmts-engine canonicalize`); unset ⇒ fold raw leaves via
	 *  the id-map at serve time. */
	TL_CANONICALIZED?: string;
	/** `/api/tl` local dev only: read shards over HTTP from this base (e.g.
	 *  `https://data.ctbk.dev`) instead of the R2 binding, whose `wrangler
	 *  dev` simulator is empty. `wrangler dev --var TL_HTTP_BASE:…`. */
	TL_HTTP_BASE?: string;
}

function todayUtc(): string {
	return new Date().toISOString().slice(0, 10);
}

function corsHeaders(env: Env): HeadersInit {
	return {
		'Access-Control-Allow-Origin': env.CORS_ORIGIN,
		'Access-Control-Allow-Methods': 'GET, OPTIONS',
		'Access-Control-Max-Age': '86400',
	};
}

function jsonResponse(data: unknown, env: Env, init?: ResponseInit): Response {
	return new Response(JSON.stringify(data), {
		...init,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'public, max-age=60',  // 1-min freshness
			...corsHeaders(env),
			...(init?.headers ?? {}),
		},
	});
}

function errorResponse(message: string, status: number, env: Env): Response {
	return jsonResponse({ error: message }, env, { status });
}

function pad2(n: number): string {
	return n.toString().padStart(2, '0');
}

interface AvailRow {
	station_id: string;
	ts: number;
	polled_at: number;
	num_bikes_available: number;
	num_ebikes_available: number;
	num_docks_available: number;
	num_bikes_disabled: number;
	num_docks_disabled: number;
	is_installed: number;
	is_renting: number;
	is_returning: number;
	last_reported: number;
}

/**
 * Read one h1 parquet shard from R2, returning only rows for `stationId`.
 *
 * Two-level cache:
 *   1. Per-station decoded JSON (~10 KB) keyed by `(date, hour, stationId)` —
 *      typical case after warm-up; an .json() that returns ~60 rows.
 *   2. Raw parquet bytes (~6 MB) keyed by R2 key — saves the R2 GET when
 *      another station from the same hour was requested earlier.
 *
 * Per-station decode uses parquet's row-group min/max stats on `station_id`
 * (compactor sorts shards by (station_id, ts) with rowGroupSize=60), so we
 * decode just one row group (~60 rows × 12 cols) instead of the whole file.
 *
 * Returns `null` if the shard doesn't exist (backfill gap or cron hasn't
 * fired yet for the just-completed hour); the caller falls through to the
 * per-minute WAL JSONs in that case.
 */
async function readH1ShardForStation(
	r2: R2Bucket,
	date: string,
	hour: string,
	stationId: string,
): Promise<AvailRow[] | null> {
	const stationCacheUrl = `https://avail.cache.internal/h1/${date}/${hour}/${stationId}.json`;
	const stationCached = await caches.default.match(stationCacheUrl);
	if (stationCached) {
		return (await stationCached.json()) as AvailRow[];
	}

	const key = `gbfs/avail/h1/${date}/${hour}.parquet`;
	const file = await asyncBufferFromR2(r2, key);
	if (!file) return null;
	const { parquetMetadataAsync, parquetReadObjects } = await import('hyparquet');
	const meta = await parquetMetadataAsync(file);

	// Walk row groups; each one's `station_id` stats tell us whether `stationId`
	// is in range. With (station_id, ts)-sorted + rg=60, typically exactly one rg
	// matches (the one for this station × this hour).
	//
	// Stats on STRING/BYTE_ARRAY columns are prefix-truncated (~16 chars) by the
	// writer to bound metadata size. To compare correctly, truncate `stationId`
	// to the same length as the stat before checking ≤.
	let rowOffset = 0;
	const targetRanges: Array<{ rowStart: number; rowEnd: number }> = [];
	for (const rg of meta.row_groups) {
		const numRows = Number(rg.num_rows);
		const sidCol = rg.columns.find((c) => c.meta_data?.path_in_schema?.[0] === 'station_id');
		const stats = sidCol?.meta_data?.statistics;
		const min = stats?.min_value as string | undefined;
		const max = stats?.max_value as string | undefined;
		const inRange =
			min === undefined ||
			max === undefined ||
			(min <= stationId.slice(0, min.length) && stationId.slice(0, max.length) <= max);
		if (inRange) {
			targetRanges.push({ rowStart: rowOffset, rowEnd: rowOffset + numRows });
		}
		rowOffset += numRows;
	}

	const stationRows: AvailRow[] = [];
	for (const { rowStart, rowEnd } of targetRanges) {
		const rows = (await parquetReadObjects({
			file,
			metadata: meta,
			rowStart,
			rowEnd,
			...R2_COALESCE,
		})) as Record<string, unknown>[];
		for (const r of rows) {
			if (r.station_id !== stationId) continue;
			for (const k of Object.keys(r)) {
				if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
			}
			stationRows.push(r as unknown as AvailRow);
		}
	}

	// Cache the per-station result for subsequent calls.
	void caches.default.put(
		stationCacheUrl,
		new Response(JSON.stringify(stationRows), {
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': 'public, max-age=86400',
			},
		}),
	);

	return stationRows;
}

interface MinuteSnapshot {
	ts: number;
	polled_at: number;
	stations: Array<Record<string, number | string>>;
}

/**
 * Read all per-minute WAL JSONs for one (date, hour). Returns flat row list.
 * Used for the current (not-yet-compacted) hour, or as a fallback when an
 * h1 shard is missing.
 */
async function readMinuteJsonsForHour(r2: R2Bucket, date: string, hour: string): Promise<AvailRow[]> {
	const result = await r2.list({ prefix: `gbfs/status/${date}/${hour}-`, limit: 100 });
	const keys = result.objects.map((o) => o.key).filter((k) => k.endsWith('.json'));
	const reads = await Promise.all(
		keys.map(async (k) => {
			const obj = await withR2Retry(`get ${k}`, () => r2.get(k));
			if (!obj) return null;
			try {
				return JSON.parse(await obj.text()) as MinuteSnapshot;
			} catch {
				return null;
			}
		}),
	);
	const rows: AvailRow[] = [];
	for (const snap of reads) {
		if (!snap) continue;
		for (const s of snap.stations) {
			rows.push({
				station_id: s.station_id as string,
				ts: snap.ts,
				polled_at: snap.polled_at,
				num_bikes_available: (s.num_bikes_available as number) ?? 0,
				num_ebikes_available: (s.num_ebikes_available as number) ?? 0,
				num_docks_available: (s.num_docks_available as number) ?? 0,
				num_bikes_disabled: (s.num_bikes_disabled as number) ?? 0,
				num_docks_disabled: (s.num_docks_disabled as number) ?? 0,
				is_installed: (s.is_installed as number) ?? 0,
				is_renting: (s.is_renting as number) ?? 0,
				is_returning: (s.is_returning as number) ?? 0,
				last_reported: (s.last_reported as number) ?? 0,
			});
		}
	}
	return rows;
}

/**
 * Get one station's rows for one UTC date. Reads from R2:
 *   - Hourly h1 shards for completed hours (for `today`, hours where
 *     the cron has fired and the shard is written; for other dates, all 24)
 *   - Per-minute WAL JSONs for hours where the h1 shard isn't ready yet
 *
 * Falls through JSON→shard if a shard is missing (backfill gap), so this
 * remains correct even before backfill completes.
 *
 * `sincePolledAt`, when set, filters to rows with `polled_at > sincePolledAt`.
 */
async function getStationDay(
	r2: R2Bucket,
	stationId: string,
	dateStr: string,
	sincePolledAt: number | null = null,
	now: Date = new Date(),
): Promise<Record<string, unknown>[]> {
	const isToday = dateStr === todayUtc();
	// Hours where the h1 shard *should* be written: every hour < currentHour,
	// with a 10-min slack for the cron+write to land. Conservative: treat the
	// just-finished hour as "still-incomplete" until :10 past the next hour.
	const currentHour = now.getUTCHours();
	const lastShardHour = isToday
		? (now.getUTCMinutes() < 10 ? currentHour - 2 : currentHour - 1)
		: 23;

	// For today, hours > currentHour haven't happened yet — no JSONs, no shard.
	// For older dates, all 24 hours have data.
	const maxHour = isToday ? currentHour : 23;
	type HourPlan = { hour: string; trySh: boolean };
	const plan: HourPlan[] = [];
	for (let h = 0; h <= maxHour; h++) {
		// For today, hours strictly after lastShardHour are not yet compacted.
		// For non-today dates, all 24 hours have shards (or fall through to JSONs).
		plan.push({ hour: pad2(h), trySh: h <= lastShardHour });
	}

	const hourResults = await Promise.all(
		plan.map(async ({ hour, trySh }) => {
			if (trySh) {
				const rows = await readH1ShardForStation(r2, dateStr, hour, stationId);
				if (rows !== null) return rows;
				// Shard missing: fall through to JSONs (backfill gap).
			}
			const rows = await readMinuteJsonsForHour(r2, dateStr, hour);
			return rows.filter((r) => r.station_id === stationId);
		}),
	);

	let rows = hourResults.flat() as unknown as Record<string, unknown>[];
	if (sincePolledAt !== null) {
		rows = rows.filter((r) => (r.polled_at as number) > sincePolledAt);
	}
	rows.sort((a, b) => {
		const dt = (a.ts as number) - (b.ts as number);
		return dt !== 0 ? dt : (a.polled_at as number) - (b.polled_at as number);
	});
	return rows;
}

/**
 * Read one station's per-month parquet from R2 (`gbfs/stations/<gbfsId>/<yyyymm>.parquet`)
 * and return rows as plain objects (same shape as D1 queries). Returns `[]` if
 * the object doesn't exist.
 */
async function getStationMonthFromR2(
	r2: R2Bucket,
	stationId: string,
	yyyymm: string,
): Promise<Record<string, unknown>[]> {
	const key = `gbfs/stations/${stationId}/${yyyymm}.parquet`;
	const obj = await withR2Retry(`get ${key}`, () => r2.get(key));
	if (!obj) return [];
	const buf = await obj.arrayBuffer();
	const file = {
		byteLength: buf.byteLength,
		slice: (start: number, end?: number) => buf.slice(start, end),
	};
	const { parquetReadObjects } = await import('hyparquet');
	const rows = await parquetReadObjects({ file }) as Record<string, unknown>[];
	// hyparquet returns int64 columns (ts, polled_at, last_reported) as BigInt;
	// coerce to Number so downstream comparisons (and JSON serialization) work.
	for (const r of rows) {
		for (const k of Object.keys(r)) {
			if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
		}
	}
	return rows;
}

function yyyymmOfDate(dateStr: string): string {
	// "2026-04-07" → "2026-04"
	return dateStr.slice(0, 7);
}

/**
 * Enumerate UTC dates from fromS (inclusive) to toS (inclusive). Today and
 * yesterday are served from h1 shards + per-minute JSONs (`getStationDay`);
 * dates ≥ 2 days old use the per-station monthly parquet produced by the
 * daily GHA compaction.
 *
 * Yesterday is in the h1 path because the daily compaction runs at ~03:55 UTC,
 * so the monthly parquet is only guaranteed to contain D-2 (and earlier) at
 * any moment in day D. Querying D-1 from the monthly would intermittently
 * miss until the cron runs each morning.
 *
 * When `sincePolledAt` is set, only rows with `polled_at > since` are returned
 * — an incremental fetch for live refresh. Skips the monthly path entirely
 * (the archive is immutable, so once a poll has been seen it can't appear in
 * an older month).
 */
async function getStationRange(
	r2: R2Bucket,
	stationId: string,
	fromS: number,
	toS: number,
	sincePolledAt: number | null = null,
	now: Date = new Date(),
): Promise<Record<string, unknown>[]> {
	const MS_PER_DAY = 86400 * 1000;
	const scanFromS = sincePolledAt !== null ? Math.max(fromS, sincePolledAt) : fromS;
	const startDay = new Date(scanFromS * 1000);
	startDay.setUTCHours(0, 0, 0, 0);
	const endDayMs = toS * 1000;

	const dates: string[] = [];
	for (let t = startDay.getTime(); t <= endDayMs; t += MS_PER_DAY) {
		dates.push(new Date(t).toISOString().slice(0, 10));
	}

	// Cutoff: dates ≥ this are "h1 territory" (today + yesterday).
	const yesterday = new Date(now.getTime() - MS_PER_DAY).toISOString().slice(0, 10);
	const h1Dates = dates.filter((d) => d >= yesterday);
	const monthlyMonths = sincePolledAt === null
		? new Set(dates.filter((d) => d < yesterday).map(yyyymmOfDate))
		: new Set<string>();

	const [h1Results, monthlyResults] = await Promise.all([
		Promise.all(h1Dates.map((d) => getStationDay(r2, stationId, d, sincePolledAt, now))),
		Promise.all([...monthlyMonths].map((m) => getStationMonthFromR2(r2, stationId, m))),
	]);

	const rows: Record<string, unknown>[] = [];
	for (const dayRows of h1Results) {
		for (const r of dayRows) {
			const ts = r.ts as number;
			if (ts >= fromS && ts <= toS) rows.push(r);
		}
	}
	// Filter monthly rows to the requested window AND to dates strictly before
	// yesterday (yesterday's data lives in `h1Results` to avoid duplication).
	const yesterdayStartS = Math.floor(new Date(yesterday + 'T00:00:00Z').getTime() / 1000);
	for (const monthRows of monthlyResults) {
		for (const r of monthRows) {
			const ts = r.ts as number;
			if (ts >= fromS && ts <= toS && ts < yesterdayStartS) rows.push(r);
		}
	}
	rows.sort((a, b) => (a.ts as number) - (b.ts as number));
	return rows;
}

/** Detect ID format: slug | uuid | short_name. Slugs are kebab words,
 *  `+`-joined per street (`lafayette+classon`, `w52+11`, `4+99`). */
export function detectIdKind(id: string): 'uuid' | 'slug' | 'short_name' {
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(id)) return 'uuid';
	if (/^[a-z0-9+-]+$/.test(id) && /[a-z+]/.test(id)) return 'slug';
	return 'short_name';
}

/** Look up a station by any ID form: slug, UUID, short_name, or an earlier
 *  slug (`station_slug_aliases`). An alias hit carries `alias: id`; its
 *  `slug` is the current one, which the FE redirects to. */
export async function lookupStation(db: D1Database, id: string): Promise<Record<string, unknown> | null> {
	const kind = detectIdKind(id);
	const col = kind === 'uuid' ? 'gbfs_station_id' : kind === 'slug' ? 'slug' : 'short_name';
	const row = await db.prepare(`SELECT * FROM stations WHERE ${col} = ?`).bind(id).first();
	if (row) return row;
	const aliased = await db.prepare(
		`SELECT s.*, a.alias FROM station_slug_aliases a JOIN stations s ON s.short_name = a.short_name WHERE a.alias = ?`
	).bind(id).first();
	if (aliased) return aliased;
	// Fallback: try other columns (in case format detection was wrong)
	const fallbackOrder = (['slug', 'short_name', 'gbfs_station_id'] as const).filter((c) => c !== col);
	for (const c of fallbackOrder) {
		const r = await db.prepare(`SELECT * FROM stations WHERE ${c} = ?`).bind(id).first();
		if (r) return r;
	}
	return null;
}

/** Look up capacity (and other metadata) for a station, by GBFS UUID. */
async function getStationCapacity(db: D1Database, gbfsId: string): Promise<number | null> {
	const row = await db.prepare(
		`SELECT capacity FROM stations WHERE gbfs_station_id = ?`
	).bind(gbfsId).first<{ capacity: number | null }>();
	return row?.capacity ?? null;
}

/** Resolve any-form ID → GBFS UUID for availability lookups. */
async function resolveToGbfsId(db: D1Database, id: string): Promise<string | null> {
	const kind = detectIdKind(id);
	if (kind === 'uuid') return id;
	const station = await lookupStation(db, id);
	return (station?.gbfs_station_id as string | null) ?? null;
}

// -----------------------------------------------------------------------------
// Multi-scale time-series query (`/api/query`)
// See specs/multiscale-timeseries-backend.md for the full design.
// Planner + helpers live in ./planQuery.ts (pure, unit-testable).
// -----------------------------------------------------------------------------

import { configureServe, ridesPyramidName, type ServeEnv } from './serve_config';
import {
	ALL_REGIONS,
	parseRidesParams,
	planQuery,
	ridesStationKey,
	type QueryInput,
	type QueryPlan,
	type Region,
	type RidesParams,
	type Side,
} from './planQuery';
import { binAndAggregate } from './bin';
import { rowGroupBatches } from './row_group_batches';
import { listExpectedShards, type Pyramid } from 'pyrmts';
import {
	AVAIL_RAW_PROJECTION,
	aggregateTotals,
	availFinalize,
	availFold,
	availRawDayKey,
	daysIn,
	decadesIn,
	parseTotalsParams,
	pickAvailAggTier,
	pickTripsAggTier,
	projectionForAvailTotals,
	tripsAggKeys,
	tripsTotalsFallbackPaths,
	type AggTier,
	type AvailAggTier,
	type AvailHistRow,
	type TotalsParams,
	type TotalsResponse,
} from './totals';
import { monthsInDashed } from './planQuery';
import { R2Store } from '@rdub/file-tree/stores/r2';
import { createHandlers } from '@rdub/file-tree/server';
import { computeAndStoreHealthSnapshot, publicHealthSnapshot, readCachedHealthSnapshot, refreshHealthInventory, shouldRefreshHealthInventory } from './health';
import { coverageKey, coverageRange, defaultCoverageRange, isDay, type CoverageDay } from './coverage';
import { EMPTY_VOCAB_KEY, makeVocab, readSeries, type Bin, type OpenShard, type ShardBytes, type Vocab } from './empty';
import { runAlerts } from './alerts';
import { DEFAULT_PYRAMID, repairGeneration, serveAvailV3, serveAvailV3Cells } from './avail_geo';
import { RIDES, serveRides } from './rides_v1';
import { retryingStorage, withR2Retry } from './r2_retry';
import { r2Storage } from 'pyrmts-cfw';
import { createRgIndexTables, fillRgIndexKey, rgIndex, rgIndexPending, rgIndexStatus } from './rg_index';
import { backfillManifestKey, compactManifestKeys, manifestStatus, pruneManifestOrphans } from './rg_manifest';
import { dropPyramidRows } from './registry_drop';
import { serveTl } from './tl';
import { perfDataPoint, requestColo, type PerfCache } from './perf';
import { DEFAULT_ROWS_BUDGET, meterCronRowsRead, meterRowsRead } from 'tk-cfw';
import { httpStorage } from './http_storage';

/**
 * Build an `AsyncBuffer` (hyparquet's slice-based file abstraction) backed by
 * R2 byte-range reads. Returns null if the object is missing.
 *
 * One `r2.head` round trip up front to learn `size`; subsequent `slice(start,
 * end)` calls become `r2.get(key, { range: { offset, length } })`. All
 * `parquetReadObjects` calls below should spread `...R2_COALESCE` so
 * hyparquet's planner coalesces selected column chunks into few byte ranges —
 * without it, `columns: [...]` makes the planner merge only touching chunks,
 * and on R2 each fetch carries non-trivial CPU overhead. 5+ projected cols × N
 * files trips the 1102 limit.
 */
async function asyncBufferFromR2(
	r2: R2Bucket,
	key: string,
): Promise<{ byteLength: number; slice: (start: number, end?: number) => Promise<ArrayBuffer> } | null> {
	const head = await r2.head(key);
	if (!head) return null;
	const byteLength = head.size;
	return {
		byteLength,
		slice: async (start: number, end?: number): Promise<ArrayBuffer> => {
			const length = (end ?? byteLength) - start;
			if (length <= 0) return new ArrayBuffer(0);
			const obj = await withR2Retry(`getRange ${key}`, () => r2.get(key, { range: { offset: start, length } }));
			if (!obj) throw new Error(`r2.get failed: ${key} [${start}, ${end ?? byteLength})`);
			return obj.arrayBuffer();
		},
	};
}

// hyparquet coalescing budget for R2 reads: merge selected column chunks into
// runs of ≤32MB — across row groups too — as long as unselected bytes stay
// ≤25% of each run. Not `maxOverfetchRatio: 1` (the old per-rg
// `columnChunkAggregation` analog): with runs now spanning rgs, 1 turns a
// projected whole-file read into a whole-file GET (2-col read of a 75MB rides
// shard: 1.5MB → 75MB). 0.25 bounds bytes at ≤1.33× the selected chunks while
// matching or beating the old GET count on real shards (e.g. 4 of 7 cols of an
// avail-v5 1m/2d shard: 5876 GETs → 23, +17% bytes).
const R2_COALESCE = { maxRunBytes: 32 << 20, maxOverfetchRatio: 0.25 };

/**
 * Read one parquet from R2, returning rows as plain objects. Returns `null` if
 * the object doesn't exist (so the caller can distinguish missing shards from
 * empty ones). BigInt columns (int64) are coerced to Number.
 */
async function readR2Parquet(
	r2: R2Bucket,
	key: string,
	columns?: string[],
): Promise<Record<string, unknown>[] | null> {
	const file = await asyncBufferFromR2(r2, key);
	if (!file) return null;
	const { parquetReadObjects } = await import('hyparquet');
	const rows = await parquetReadObjects({
		file,
		columns,
		...R2_COALESCE,
	}) as Record<string, unknown>[];
	for (const r of rows) {
		for (const k of Object.keys(r)) {
			if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
		}
	}
	return rows;
}

/**
 * Read one parquet from R2, returning ONLY rows where the given id-column
 * matches any of the given filter values. Uses parquet row-group min/max
 * stats on the id-column to skip non-matching row groups (avail-agg sorts
 * by `(station_id, ...)`, trips-agg by `(short_name, ...)`; see
 * specs/multiscale-timeseries-v2.md §Storage layout).
 *
 * Returns `null` if the object doesn't exist. Empty array if it exists but
 * no matching rows.
 *
 * On legacy single-row-group files (pre-resort), the min/max range covers
 * all ids → all row groups read → fall back to full decode + filter
 * (same as `readR2Parquet`). Pruning becomes effective once files are
 * regenerated with the new layout.
 */
async function readR2ParquetStationPruned(
	r2: R2Bucket,
	key: string,
	ids: string[],
	columns?: string[],
	idCol: string = 'station_id',
): Promise<Record<string, unknown>[] | null> {
	const file = await asyncBufferFromR2(r2, key);
	if (!file) return null;
	const { parquetMetadataAsync, parquetReadObjects } = await import('hyparquet');
	const meta = await parquetMetadataAsync(file);

	// Pick row groups whose id-col min/max range overlaps any filter id.
	// String stats are prefix-truncated by some writers; truncate filter ids
	// to the same length when comparing.
	let rowOffset = 0;
	const targetRanges: Array<{ rowStart: number; rowEnd: number }> = [];
	for (const rg of meta.row_groups) {
		const numRows = Number(rg.num_rows);
		const sidCol = rg.columns.find((c) => c.meta_data?.path_in_schema?.[0] === idCol);
		const stats = sidCol?.meta_data?.statistics;
		const min = stats?.min_value as string | undefined;
		const max = stats?.max_value as string | undefined;
		const inRange =
			min === undefined ||
			max === undefined ||
			ids.some(
				(sid) => min <= sid.slice(0, min.length) && sid.slice(0, max.length) <= max,
			);
		if (inRange) {
			targetRanges.push({ rowStart: rowOffset, rowEnd: rowOffset + numRows });
		}
		rowOffset += numRows;
	}

	if (targetRanges.length === 0) return [];

	const sidSet = new Set(ids);
	const out: Record<string, unknown>[] = [];
	for (const { rowStart, rowEnd } of targetRanges) {
		// Pass `metadata` to skip footer re-parse; spread `R2_COALESCE` so
		// hyparquet's planner coalesces all selected column chunks of this rg
		// into ONE R2 GET (see `asyncBufferFromR2` doc).
		const rows = (await parquetReadObjects({
			file,
			metadata: meta,
			rowStart,
			rowEnd,
			columns,
			...R2_COALESCE,
		})) as Record<string, unknown>[];
		for (const r of rows) {
			if (!sidSet.has(r[idCol] as string)) continue;
			for (const k of Object.keys(r)) {
				if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
			}
			out.push(r);
		}
	}
	return out;
}

/**
 * Read one parquet from R2 into `fold`, without ever holding the whole file
 * as JS objects: station-filtered reads are rg-pruned (few rows); unfiltered
 * reads fold `FOLD_BATCH_ROWS` rows (whole row groups) at a time. A month's
 * `avail/agg/d1` file is ~3.7M rows ≈ 790MB of decoded objects — far past the
 * 128MB isolate cap, which 503'd every unfiltered daily-bin query. Returns
 * false if the object doesn't exist.
 */
const FOLD_BATCH_ROWS = 50_000;
async function readAndFold(
	r2: R2Bucket,
	key: string,
	stationFilter: string[] | null,
	columns: string[],
	fold: (rows: Record<string, unknown>[]) => void,
): Promise<boolean> {
	if (stationFilter) {
		const rows = await readR2ParquetStationPruned(r2, key, stationFilter, columns);
		if (rows === null) return false;
		if (rows.length > 0) fold(rows);
		return true;
	}
	const file = await asyncBufferFromR2(r2, key);
	if (!file) return false;
	const { parquetMetadataAsync, parquetReadObjects } = await import('hyparquet');
	const metadata = await parquetMetadataAsync(file);
	for (const { rowStart, rowEnd } of rowGroupBatches(metadata.row_groups.map((rg) => Number(rg.num_rows)), FOLD_BATCH_ROWS)) {
		const rows = await parquetReadObjects({ file, metadata, rowStart, rowEnd, columns, ...R2_COALESCE }) as Record<string, unknown>[];
		for (const r of rows) {
			for (const k of Object.keys(r)) {
				if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
			}
		}
		fold(rows);
	}
	return true;
}

/** Parse and validate `/api/query` params; throws on invalid input. */
function parseQueryParams(params: URLSearchParams): QueryInput {
	const kind = params.get('kind');
	if (kind !== 'trips' && kind !== 'availability') {
		throw new Error(`kind must be 'trips' or 'availability' (got ${kind})`);
	}
	const station = params.get('station') ?? undefined;
	const regionRaw = params.get('region');
	if ((station === undefined) === (regionRaw === null)) {
		throw new Error(`exactly one of station= or region= required`);
	}
	let regions: Region[] | undefined;
	if (regionRaw !== null) {
		regions = regionRaw.split(',').map((s) => s.trim()) as Region[];
		for (const r of regions) {
			if (!ALL_REGIONS.includes(r)) throw new Error(`invalid region: ${r}`);
		}
	}
	const fromS = parseInt(params.get('from') ?? '', 10);
	const toS = parseInt(params.get('to') ?? '', 10);
	if (!Number.isFinite(fromS) || !Number.isFinite(toS) || fromS > toS) {
		throw new Error(`invalid from/to`);
	}
	const binRaw = params.get('bin');
	const targetPxPerBinRaw = params.get('targetPxPerBin');
	const plotWidthRaw = params.get('plotWidth');
	const hasBin = binRaw !== null;
	const hasTarget = targetPxPerBinRaw !== null && plotWidthRaw !== null;
	if (hasBin === hasTarget) {
		throw new Error(`exactly one of bin= or (targetPxPerBin= + plotWidth=) required`);
	}
	const binMs = hasBin ? parseInt(binRaw, 10) : undefined;
	const targetPxPerBin = hasTarget ? parseInt(targetPxPerBinRaw, 10) : undefined;
	const plotWidth = hasTarget ? parseInt(plotWidthRaw, 10) : undefined;
	if (hasBin && (!Number.isFinite(binMs) || (binMs as number) <= 0)) {
		throw new Error(`invalid bin: ${binRaw}`);
	}
	if (hasTarget && (!Number.isFinite(targetPxPerBin) || !Number.isFinite(plotWidth))) {
		throw new Error(`invalid targetPxPerBin/plotWidth`);
	}

	const fields = params.get('fields')?.split(',').map((s) => s.trim()) ?? undefined;
	const dims = params.get('dims')?.split(',').map((s) => s.trim()) ?? undefined;
	const sideRaw = params.get('side');
	if (sideRaw !== null && sideRaw !== 'start' && sideRaw !== 'end') {
		throw new Error(`side must be 'start' or 'end'`);
	}
	if (sideRaw !== null && station === undefined) {
		throw new Error(`side= only valid with station=`);
	}
	const side = (sideRaw as Side | null) ?? undefined;
	return { kind, station, regions, fromS, toS, binMs, targetPxPerBin, plotWidth, fields, dims, side };
}

/** Execute a planned query: read all shards in parallel, filter, bin, merge. */
async function executeQuery(
	r2: R2Bucket,
	q: QueryInput,
	plan: QueryPlan,
): Promise<{ rows: Record<string, unknown>[]; missing: string[] }> {
	const results = await Promise.all(
		plan.paths.map(async (key) => ({ key, rows: await readR2Parquet(r2, key, q.fields) })),
	);
	const missing: string[] = [];
	const merged: Record<string, unknown>[] = [];
	for (const { key, rows } of results) {
		if (rows === null) { missing.push(key); continue; }
		for (const r of rows) {
			// Per-station filter by side (if requested).
			if (q.side !== undefined && r.side !== undefined && r.side !== q.side) continue;
			merged.push(r);
		}
	}
	// Per-station trips files store one record per ride with no explicit
	// `count` column — synthesize one. Region pre-aggs (h1/n1) already
	// carry `count` from the upstream aggregator. Availability dispatches
	// to a separate aggregator (mean/min/max/percentiles per metric col).
	const synthesizeCount = q.kind === 'trips' && plan.tier === 'raw';
	const binned = binAndAggregate(merged, {
		kind: q.kind,
		binMs: plan.binMs,
		fromS: q.fromS,
		toS: q.toS,
		dims: q.dims ?? [],
		synthesizeCount,
	});
	return { rows: binned, missing };
}

/**
 * Execute an `/api/totals` request (trips path). Tier-stitching:
 *
 *   1. Pick the coarsest agg tier that fits the window via `pickTripsAggTier`.
 *      For a window ≥ 1y: mo1; ≥ 1mo: d1; ≥ 1d: h1; else: skip step 2.
 *   2. Try reading the corresponding `trips/agg/<tier>/<window>.parquet`
 *      shards. If ALL shards are 404 (the agg pipeline hasn't produced them
 *      yet — `ctbk trips-agg` is not yet built), fall through to step 3.
 *   3. Fallback: per `tripsTotalsFallbackPaths` —
 *        scope=stations + filter.short_name → per-station rides parquets
 *        scope=regions / scope=all → per-region h1 yearly shards (already on R2)
 *      With `synthesizeCount=true` for the per-station fallback (raw rides files
 *      have no explicit `count` column).
 *
 * Once `ctbk trips-agg` is producing files, the fallback branch can be deleted
 * (mark and search for 'tripsTotalsFallbackPaths' to find it).
 */
async function executeTotalsQuery(
	r2: R2Bucket,
	p: TotalsParams,
): Promise<TotalsResponse> {
	// Step 1+2: try the agg-tier shards first. Only project columns we need.
	// Agg tier is only routed when `filter.short_name` is set so we can rg-prune
	// (full decode of a year-period d1 file or decade-period mo1 file would OOM
	// the 128 MB worker — needs streaming-aggregation, deferred). For scope=all
	// or scope=regions without a station filter, fall through to the per-region
	// rolled rides fallback which is small enough to decode in full.
	const projection = projectionForTotals(p);
	const aggTier = pickTripsAggTier(p.fromS, p.toS);
	if (aggTier && p.filterShortName?.length) {
		const aggKeys = tripsAggKeys(aggTier, p.fromS, p.toS);
		const aggResults = await Promise.all(
			aggKeys.map((k) => readR2ParquetStationPruned(r2, k, p.filterShortName!, projection, 'short_name')),
		);
		const allMissing = aggResults.every((r) => r === null);
		if (!allMissing) {
			const merged: Record<string, unknown>[] = [];
			for (const r of aggResults) if (r) for (const row of r) merged.push(row);
			const rows = aggregateTotals(merged, p, /* synthesizeCount */ false);
			return { kind: p.kind, metric: p.metric, scope: p.scope, tier: aggTier, rows };
		}
	}

	// Step 3: fallback to existing R2 parquets (per-station or per-region).
	const fallback = tripsTotalsFallbackPaths(p);
	const fallbackResults = await Promise.all(
		fallback.paths.map((k) => readR2Parquet(r2, k, projection)),
	);
	const merged: Record<string, unknown>[] = [];
	for (const r of fallbackResults) if (r) for (const row of r) merged.push(row);
	// Per-station fallback files have no explicit `count`; per-region h1 shards do.
	const synthesizeCount = fallback.tier === 'fallback-stations';
	// Per-station fallback files lack `short_name` as a column (they're keyed by
	// filename). Inject it so `aggregateTotals` can group by station.
	if (fallback.tier === 'fallback-stations' && p.filterShortName) {
		// Re-walk results, tagging each row with its source short_name.
		merged.length = 0;
		fallbackResults.forEach((rows, i) => {
			if (!rows) return;
			const shortName = p.filterShortName![i];
			for (const r of rows) {
				if (r.short_name === undefined) r.short_name = shortName;
				merged.push(r);
			}
		});
	}
	const rows = aggregateTotals(merged, p, synthesizeCount);
	return { kind: p.kind, metric: p.metric, scope: p.scope, tier: fallback.tier, rows };
}

/**
 * Convert a stream of per-minute poll rows (`AvailRow[]`) into the long-format
 * histogram rows (`AvailHistRow[]`) that `availFold` consumes. Each input row
 * yields 5 output rows (one per metric); each cell carries `minutes=1`.
 *
 * Used to stitch raw, per-minute data from in-progress periods (today's h1
 * shards + WAL JSONs) into the same `availFold` pipeline that consumes closed-
 * day h1-agg parquets — so the answer for any window is identical regardless
 * of whether the agg file existed.
 */
function pollRowsToHistRows(rows: AvailRow[]): AvailHistRow[] {
	const out: AvailHistRow[] = [];
	for (const r of rows) {
		out.push({ dt: r.ts, station_id: r.station_id, metric: 'bikes',    state: r.num_bikes_available,  minutes: 1 });
		out.push({ dt: r.ts, station_id: r.station_id, metric: 'ebikes',   state: r.num_ebikes_available, minutes: 1 });
		out.push({ dt: r.ts, station_id: r.station_id, metric: 'docks',    state: r.num_docks_available,  minutes: 1 });
		out.push({ dt: r.ts, station_id: r.station_id, metric: 'disabled', state: r.num_bikes_disabled,   minutes: 1 });
		out.push({ dt: r.ts, station_id: r.station_id, metric: 'pending',  state: r.num_docks_disabled,   minutes: 1 });
	}
	return out;
}

/** Enumerate UTC days (YYYY-MM-DD) of the calendar month identified by ym
 *  (YYYY-MM). Used by the avail-tier resolver to roll up an in-progress month
 *  from per-day h1 sources. */
function daysInMonth(ym: string): string[] {
	const y = parseInt(ym.slice(0, 4), 10);
	const m = parseInt(ym.slice(5, 7), 10);
	const days: string[] = [];
	for (let d = 1; d <= 31; d++) {
		const dt = new Date(Date.UTC(y, m - 1, d));
		if (dt.getUTCMonth() !== m - 1) break;  // d overflowed past last day of month
		days.push(`${y}-${pad2(m)}-${pad2(d)}`);
	}
	return days;
}

/** Enumerate YYYY-MM strings for all 12 calendar months of `year`. */
function monthsInYear(year: number): string[] {
	const out: string[] = [];
	for (let m = 1; m <= 12; m++) out.push(`${year}-${pad2(m)}`);
	return out;
}

/**
 * Stitch one in-progress UTC day's per-minute poll data into the running
 * histogram `groups`. Sources (in `getStationDay`'s priority order) are
 * h1 raw shards for closed hours + WAL JSONs for the current incomplete
 * hour — same path that serves `/api/stations/:id/range?date=…` for today.
 *
 * Per-station — relies on `stationFilter` being non-empty. (Multi-station
 * stitch over thousands of stations would require a different approach;
 * the FE only hits this path with a single station_id today.)
 */
async function stitchInProgressDay(
	r2: R2Bucket,
	date: string,
	stationFilter: string[],
	p: TotalsParams,
	groups: Map<string, ReturnType<typeof initGroupsType>>,
): Promise<void> {
	const dayResults = await Promise.all(
		stationFilter.map((sid) => getStationDay(r2, sid, date)),
	);
	for (const rows of dayResults) {
		const hist = pollRowsToHistRows(rows as unknown as AvailRow[]);
		availFold(hist, p, groups as never);
	}
}

/**
 * Resolve one period (raw day / h1 day / d1 month / mo1 decade) into the
 * running histogram `groups`, transparently falling through to finer tiers
 * when the agg file for an in-progress period doesn't exist yet.
 *
 *   raw | period = YYYY-MM-DD: try `gbfs/avail/raw/day/<date>.parquet`
 *       | (per-poll bundle for sub-hour binning). If missing and past:
 *       | fall back to 24 h1 raw shards. If period == today: stitch via
 *       | `stitchInProgressDay`.
 *
 *   h1  | period = YYYY-MM-DD: try `avail/agg/h1/<date>.parquet`. If missing
 *       | and date == today (UTC): stitch raw via `stitchInProgressDay`.
 *       | If missing and date is past: silently skip (true backfill gap).
 *
 *   d1  | period = YYYY-MM: try `avail/agg/d1/<ym>.parquet`. If missing and
 *       | ym is the current calendar month: recurse h1 over each day of the
 *       | month up through today. If missing and past: skip.
 *
 *   mo1 | period = YYYY (decade-aligned, e.g. "2020"): try
 *       | `avail/agg/mo1/<decade>.parquet`. If missing and decade contains
 *       | the current year: recurse d1 over months in the in-progress year.
 *       | If missing and past: skip.
 *
 * Coarser tiers fall through to the next-finer one only when needed; closed
 * past periods read one agg file and stop. The total file count for a typical
 * "last 7d at 1h bins" query is ≤ 7, all h1.
 */
async function resolveAvailTier(
	r2: R2Bucket,
	tier: AvailAggTier,
	period: string,
	stationFilter: string[] | null,
	p: TotalsParams,
	groups: Map<string, ReturnType<typeof initGroupsType>>,
	now: Date = new Date(),
): Promise<void> {
	if (tier === 'raw') {
		const today = now.toISOString().slice(0, 10);
		if (period === today) {
			if (stationFilter) await stitchInProgressDay(r2, period, stationFilter, p, groups);
			// else: multi-station stitch would require iterating all stations; deferred.
			return;
		}
		const rawProj = AVAIL_RAW_PROJECTION as string[];
		const foldPolls = (rows: Record<string, unknown>[]) =>
			availFold(pollRowsToHistRows(rows as unknown as AvailRow[]), p, groups as never);
		if (await readAndFold(r2, availRawDayKey(period), stationFilter, rawProj, foldPolls)) return;
		// /day raw missing for a closed day → backfill gap. Fall back to the
		// 24 h1 raw shards (built by the per-hour compactor before /day raw
		// existed). Idempotent vs. /day raw — same poll rows. Unfiltered reads
		// go one shard at a time (bounded heap); filtered ones are rg-pruned.
		const hourKeys = Array.from({ length: 24 }, (_, h) => `gbfs/avail/h1/${period}/${pad2(h)}.parquet`);
		if (stationFilter) {
			await Promise.all(hourKeys.map((k) => readAndFold(r2, k, stationFilter, rawProj, foldPolls)));
		} else {
			for (const k of hourKeys) await readAndFold(r2, k, null, rawProj, foldPolls);
		}
		return;
	}

	const projection = projectionForAvailTotals(p);
	const key =
		tier === 'h1'  ? `avail/agg/h1/${period}.parquet` :
		tier === 'd1'  ? `avail/agg/d1/${period}.parquet` :
		                 `avail/agg/mo1/${period}.parquet`;
	const foldHist = (rows: Record<string, unknown>[]) => availFold(rows as unknown as AvailHistRow[], p, groups as never);
	if (await readAndFold(r2, key, stationFilter, projection, foldHist)) return;

	// Agg file missing. Fall through to finer tier IFF this period is in-progress.
	const today = now.toISOString().slice(0, 10);
	const currentYm = today.slice(0, 7);
	const currentYear = parseInt(today.slice(0, 4), 10);

	if (tier === 'h1') {
		if (period === today) {
			if (stationFilter) await stitchInProgressDay(r2, period, stationFilter, p, groups);
			// else: multi-station stitch would require iterating all stations; deferred.
		}
		return;
	}

	if (tier === 'd1') {
		if (period !== currentYm) return;  // past month with backfill gap
		const days = daysInMonth(period).filter((d) => d <= today);
		await Promise.all(days.map((d) => resolveAvailTier(r2, 'h1', d, stationFilter, p, groups, now)));
		return;
	}

	// mo1
	const decade = parseInt(period, 10);
	if (currentYear < decade || currentYear >= decade + 10) return;  // past decade
	// In-progress decade: roll up from d1 for each year in [decade, currentYear].
	// Closed years (< currentYear) should already be in the missing mo1 file —
	// but since the file is missing, fall through and read each year's d1.
	const months: string[] = [];
	for (let y = decade; y <= currentYear; y++) {
		for (const ym of monthsInYear(y)) {
			if (ym <= currentYm) months.push(ym);
		}
	}
	await Promise.all(months.map((ym) => resolveAvailTier(r2, 'd1', ym, stationFilter, p, groups, now)));
}

/**
 * Execute an `/api/totals` request (availability path).
 *
 * Multi-tier read with transparent stitching for in-progress periods (today,
 * current calendar month, current decade): when the agg file doesn't exist
 * yet, fall through to the next-finer tier — recursively, all the way down
 * to per-minute polls (h1 raw shards + WAL JSONs) for today.
 *
 * Streaming fold avoids holding all parsed rows in JS-object form at once
 * — h1 daily shards can be ~3.5M rows over a 7-day window which OOMs the
 * Worker at the 128MB cap. Per-group histogram state is bounded by
 * (n_stations × n_distinct_states) per metric — typically <5000 entries
 * even at a year-wide query.
 *
 * For station-filtered queries, parquet reads use row-group pruning on the
 * `(station_id, …)`-sorted layout (~1 station per row group → ~few KB
 * decoded per file). Without a station filter, reads are sequential to
 * keep peak heap bounded by one file at a time.
 */
async function executeAvailTotalsQuery(
	r2: R2Bucket,
	p: TotalsParams,
): Promise<TotalsResponse> {
	const tier = pickAvailAggTier(p.fromS, p.toS, p.binS);
	const groups = new Map<string, ReturnType<typeof initGroupsType>>();
	const stationFilter = p.filterStationId?.length ? p.filterStationId : null;
	const now = new Date();

	// Periods to resolve, at the picked tier's natural granularity.
	const periods: string[] =
		tier === 'raw' ? daysIn(p.fromS, p.toS) :
		tier === 'h1'  ? daysIn(p.fromS, p.toS) :
		tier === 'd1'  ? monthsInDashed(p.fromS, p.toS) :
		                 decadesIn(p.fromS, p.toS);

	if (stationFilter) {
		// Parallelize station-filtered (rg-pruned) reads.
		const CONCURRENCY = 6;
		let next = 0;
		async function worker() {
			while (true) {
				const i = next++;
				if (i >= periods.length) return;
				await resolveAvailTier(r2, tier, periods[i], stationFilter, p, groups, now);
			}
		}
		await Promise.all(Array.from({ length: Math.min(CONCURRENCY, periods.length) }, worker));
	} else {
		// Sequential: full-file scans need bounded peak heap.
		for (const period of periods) {
			await resolveAvailTier(r2, tier, period, null, p, groups, now);
		}
	}

	const rows = availFinalize(groups as never, p);
	return { kind: p.kind, metric: p.metric, scope: p.scope, tier, rows };
}

// Type-helper for the `groups` map; avoids importing the `AvailAcc` interface
// (it's an internal type of totals.ts). The actual shape is `Map<string,
// {key, dimVals, hist}>` — only used as an opaque accumulator here.
function initGroupsType(): never { throw new Error('not callable'); }

/** Columns to project from parquet for `/api/totals`. Keeps R2 byte-scan
 *  small. `dt` + scope key + dim columns + sum-monoid metric columns. */
function projectionForTotals(p: TotalsParams): string[] {
	const cols = new Set<string>(['dt', 'count', 'duration_s', 'duration_s_sq']);
	if (p.scope === 'stations') cols.add('short_name');
	if (p.scope === 'regions') cols.add('region');
	for (const d of p.dims) cols.add(d);
	if (p.filterShortName) cols.add('short_name');
	if (p.filterRegion) cols.add('region');
	if (p.filterSide) cols.add('side');
	return [...cols];
}

/**
 * Execute a `/api/rides` request: read the per-station parquet from R2, filter
 * by dt range / counterpart / side, sort, paginate. Returns `null` if the
 * station file doesn't exist (caller surfaces 404).
 */
async function executeRidesQuery(
	r2: R2Bucket,
	q: RidesParams,
): Promise<{ rows: Record<string, unknown>[]; totalRows: number; page: number; pageSize: number } | null> {
	const key = ridesStationKey(q.station);
	const rows = await readR2Parquet(r2, key);
	if (rows === null) return null;

	// Filter
	const filtered: Record<string, unknown>[] = [];
	for (const r of rows) {
		const dt = r.dt as number | undefined;
		if (dt === undefined || dt < q.fromS || dt > q.toS) continue;
		if (q.side !== undefined && r.side !== q.side) continue;
		if (q.counterpart !== undefined && r.counterpart_short_name !== q.counterpart) continue;
		filtered.push(r);
	}

	// Sort. Numeric columns compare as numbers; string columns lexicographically.
	const sortBy = q.sortBy;
	const dir = q.sortDir === 'asc' ? 1 : -1;
	filtered.sort((a, b) => {
		const av = a[sortBy];
		const bv = b[sortBy];
		// Stable secondary sort by dt to keep paging deterministic when the
		// primary key has ties (e.g. many rides at the same minute).
		const primary =
			typeof av === 'number' && typeof bv === 'number'
				? (av - bv)
				: String(av ?? '') < String(bv ?? '') ? -1
					: String(av ?? '') > String(bv ?? '') ? 1
						: 0;
		if (primary !== 0) return primary * dir;
		if (sortBy === 'dt') return 0;
		const aDt = (a.dt as number) ?? 0;
		const bDt = (b.dt as number) ?? 0;
		return (aDt - bDt) * dir;
	});

	const totalRows = filtered.length;
	const start = q.page * q.pageSize;
	const slice = filtered.slice(start, start + q.pageSize);
	return { rows: slice, totalRows, page: q.page, pageSize: q.pageSize };
}

/** Pyramids whose registrations the cron reconciles: D1 pyramid name →
 *  R2 key prefix, plus ladder + genesis (rides ladders/geneses differ
 *  from avail's; omitted → avail defaults). `everyMinute`: also recheck
 *  recently ended tiles on the minutes between hourly passes. */
const reconcilePyramids = (): { name: string; prefix: string; rides?: boolean; everyMinute?: boolean }[] => [
	// The cascade Lambda (5-min ticks) writes avail-v6's tiles but has no D1
	// client (since the 2026-07-28 D1 split): this cron is their only
	// registrar, and a tile is served once it's registered.
	{ name: 'avail-v6', prefix: 'avail-v6/', everyMinute: true },
	// Same ladder + genesis as avail-v6 (`configs/pyramids/smg-v1.yaml`); the
	// daily Batch `-f` fill writes shards but doesn't register them.
	{ name: 'smg-v1', prefix: 'smg-v1/' },
	{ name: ridesPyramidName('start'), prefix: 'rides/start/', rides: true },
	{ name: ridesPyramidName('end'), prefix: 'rides/end/', rides: true },
];

/** Between hourly passes, `everyMinute` pyramids recheck the tiles whose
 *  periods ended in this window. A tile the cascade hasn't written yet
 *  misses its HEAD until the next cascade tick (≤5 min). */
const RECONCILE_RECENT_MS = 60 * 60_000;

/** Which of `slots` have a `pyramid_shards` row: one primary-key lookup per
 *  slot, so D1 reads about two rows per slot rather than the pyramid's
 *  whole registry. `CROSS JOIN` keeps `json_each` as the outer loop: with
 *  a plain `JOIN`, D1's planner scans the pyramid's rows once per slot. */
async function registeredSlots(
	db: D1Database,
	pyramid: string,
	slots: { tier: string; shardDur: string | number; periodStart: Date }[],
): Promise<Set<string>> {
	const rs = await db.prepare(
		'SELECT s.tier, s.shard_dur, s.period_start FROM json_each(?) j CROSS JOIN pyramid_shards s '
		+ 'ON s.pyramid = ? AND s.tier = j.value ->> 0 AND s.shard_dur = j.value ->> 1 AND s.period_start = j.value ->> 2',
	).bind(
		JSON.stringify(slots.map((e) => [e.tier, String(e.shardDur), e.periodStart.getTime()])),
		pyramid,
	).all<{ tier: string; shard_dur: string; period_start: number }>();
	return new Set((rs.results ?? []).map((r) => slotKey(r.tier, String(r.shard_dur), r.period_start)));
}

const slotKey = (tier: string, shardDur: string, periodStart: number) => `${tier}|${shardDur}|${periodStart}`;

/** Register expected-cover shards that exist on R2 but are missing from
 *  `pyramid_shards`: expected(min-cover of [genesis, now)) − registered
 *  **slots** `(tier, shard_dur, period_start)`, HEAD-verified on R2.
 *  Slot- not key-compared: under a content-hashed `keyTemplate` a slot's
 *  row points at `…{period}.<hash>.parquet`, and the hashless expected key
 *  may still exist as an orphan — a key comparison would swap the slot
 *  back to that stale blob every tick. Same semantics as the Python-side
 *  `reconcile_registrations` — expected-cover-filtered, so rebuild
 *  scaffolds (deliberately unregistered sub-rung tiles) are never
 *  registered. `hourly`: every pyramid's whole cover; otherwise only the
 *  `everyMinute` pyramids' tiles whose periods ended in the last hour. A tile
 *  no batch has written yet (smg-v1's today, rides past the last tripdata
 *  month) is HEADed once an hour, not every minute. */
async function reconcileRegistry(env: Env, hourly: boolean): Promise<void> {
	const { TIERS, AVAIL_GENESIS } = await import('./avail_geo');
	const { V5_TIERS, RIDES_GENESIS } = await import('./rides_v1');
	const now = new Date();
	const due = now.getTime();
	for (const { name: pyramid, prefix, rides, everyMinute } of reconcilePyramids()) {
		if (!hourly && !everyMinute) continue;
		// listExpectedShards only reads `.tiers` and `.keyTemplate` (same
		// stub-cast as health.ts's pyramidCover).
		const pyr = {
			tiers: rides ? V5_TIERS : TIERS,
			keyTemplate: `${prefix}{tier}/{shard}/{period}.parquet`,
		} as unknown as Pyramid;
		const expected = listExpectedShards(pyr, { from: rides ? RIDES_GENESIS : AVAIL_GENESIS, to: now })
			.filter((e) => e.periodEnd.getTime() <= due && (hourly || e.periodEnd.getTime() > due - RECONCILE_RECENT_MS));
		if (!expected.length) continue;
		const registered = await registeredSlots(env.DB, pyramid, expected);
		const candidates = expected.filter((e) => !registered.has(slotKey(e.tier, String(e.shardDur), e.periodStart.getTime())));
		const stranded = [];
		for (const e of candidates) {
			if (await env.R2.head(e.key)) stranded.push(e);
		}
		if (!stranded.length) continue;
		const stmt = env.DB.prepare(
			'INSERT OR REPLACE INTO pyramid_shards '
			+ '(pyramid, tier, shard_dur, period_start, period_end, key, written_at) '
			+ 'VALUES (?, ?, ?, ?, ?, ?, ?)');
		const nowMs = Date.now();
		for (let i = 0; i < stranded.length; i += 40) {
			await env.DB.batch(stranded.slice(i, i + 40).map((e) => stmt.bind(
				pyramid, e.tier, String(e.shardDur),
				e.periodStart.getTime(), e.periodEnd.getTime(), e.key, nowMs)));
		}
		console.log(`registry-reconcile: ${pyramid}: registered ${stranded.length} stranded `
			+ `(${stranded.slice(0, 5).map((e) => e.key).join(', ')}${stranded.length > 5 ? ', …' : ''})`);
	}
}

// ─── /api/empty support ──────────────────────────────────────────────────────

/** One R2 shard object as a `ShardBytes` accessor (whole / suffix / range GETs). */
function r2Shard(R2: R2Bucket, key: string): ShardBytes {
	return {
		async tail(n) {
			const obj = await R2.get(key, { range: { suffix: n } });
			return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
		},
		async range(off, n) {
			const obj = await R2.get(key, { range: { offset: off, length: n } });
			return new Uint8Array(await obj!.arrayBuffer());
		},
		async whole() {
			const obj = await R2.get(key);
			return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
		},
	};
}

/** Station vocab is append-only; cache per isolate. */
let emptyVocab: Vocab | undefined;
async function loadEmptyVocab(R2: R2Bucket): Promise<Vocab> {
	if (emptyVocab) return emptyVocab;
	const obj = await R2.get(EMPTY_VOCAB_KEY);
	if (!obj) throw new Error(`empty vocab missing: ${EMPTY_VOCAB_KEY}`);
	const j = (await obj.json()) as { stations: string[] };
	emptyVocab = makeVocab(j.stations);
	return emptyVocab;
}

/** Bucket resolution for a span when `bin` isn't given: minute ≤2d, hour ≤90d, else day. */
function autoBin(from: string, to: string): Bin {
	const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
	return days <= 2 ? 'minute' : days <= 90 ? 'hour' : 'day';
}

const handlers = {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		configureServe(env);
		const url = new URL(request.url);

		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: corsHeaders(env) });
		}

		if (url.pathname === '/health') {
			return jsonResponse({ status: 'ok' }, env);
		}

		// What's deployed here: the stamp `gbfs/deploy.sh` bakes in. Absent
		// fields ⇒ deployed some other way (a bare `wrangler deploy`).
		if (url.pathname === '/api/version') {
			return jsonResponse({
				sha: env.GIT_SHA ?? null,
				dirty: env.GIT_DIRTY == null ? null : env.GIT_DIRTY === '1',
				deployedAt: env.DEPLOYED_AT ?? null,
				env: env.DEPLOY_ENV ?? null,
			}, env);
		}

		// /api/health — pipeline health snapshot (feed + compactions +
		// cascade tier coverage). See specs/gbfs-health-page.md.
		//
		// Served from the cron-refreshed R2 snapshot (~100 ms) — live
		// compute takes ~7 s of R2 listings + D1 scans. `?live=1` forces a
		// recompute (which also refreshes the cache). Stale/missing cache
		// falls back to live compute transparently.
		// Shard-registration proxy for the cascade Lambdas (see
		// `Env.REGISTRY_SECRET`). Deliberately narrow: register rows +
		// list registered keys — no general SQL surface.
		if (url.pathname === '/api/registry' && request.method === 'POST') {
			if (!env.REGISTRY_SECRET) return errorResponse('registry proxy disabled', 404, env);
			const auth = request.headers.get('Authorization') ?? '';
			if (auth !== `Bearer ${env.REGISTRY_SECRET}`) return errorResponse('unauthorized', 403, env);
			try {
				const body = await request.json<{ op: string; pyramid?: string; pyramids?: string[]; key?: string; limit?: number; dry_run?: boolean; after?: string; rows?: {
					pyramid: string; tier: string; shard_dur: string;
					period_start: number; period_end: number; key: string; written_at: number;
				}[] }>();
				// 2026-07-28 D1 split-brain forensics: the worker executes at the
				// caller's entry colo, so this names which colo/egress-IP the
				// (possibly divergent) binding request runs from.
				const cf: any = (request as any).cf ?? {};
				const entry = {
					colo: cf.colo, ip: request.headers.get('CF-Connecting-IP'),
					asn: cf.asn, asOrganization: cf.asOrganization,
					ray: request.headers.get('cf-ray'),
				};
				console.log(`registry: op=${body.op} colo=${entry.colo} ray=${entry.ray} ip=${entry.ip} asn=${entry.asn} (${entry.asOrganization})`);
				if (body.op === 'existing_keys') {
					if (!body.pyramid) return errorResponse('pyramid required', 400, env);
					const rs = await env.DB.prepare(
						'SELECT key FROM pyramid_shards WHERE pyramid = ?').bind(body.pyramid).all<{ key: string }>();
					const meta: any = (rs as any).meta ?? {};
					console.log(`registry: existing_keys n=${rs.results?.length ?? 0} d1_meta=${JSON.stringify(meta)}`);
					return jsonResponse({ keys: (rs.results ?? []).map((r) => r.key), entry, d1: meta }, env);
				}
				if (body.op === 'register') {
					const rows = body.rows ?? [];
					const stmt = env.DB.prepare(
						'INSERT OR REPLACE INTO pyramid_shards '
						+ '(pyramid, tier, shard_dur, period_start, period_end, key, written_at) '
						+ 'VALUES (?, ?, ?, ?, ?, ?, ?)');
					const results = await env.DB.batch(rows.map((r) => stmt.bind(
						r.pyramid, r.tier, r.shard_dur, r.period_start, r.period_end, r.key, r.written_at)));
					const meta: any = (results[0] as any)?.meta ?? {};
					console.log(`registry: register n=${rows.length} keys=${rows.map((r) => r.key).join(',')} d1_meta=${JSON.stringify(meta)}`);
					return jsonResponse({ registered: rows.length, entry, d1: meta }, env);
				}
				// RG-manifest ops (`specs/rg-manifest.md`; `ctbk gbfs manifest`).
				if (body.op === 'manifest_status') {
					if (!body.pyramid) return errorResponse('pyramid required', 400, env);
					return jsonResponse(await manifestStatus(env.DB, body.pyramid), env);
				}
				if (body.op === 'manifest_prune') {
					if (!body.pyramid) return errorResponse('pyramid required', 400, env);
					return jsonResponse(await pruneManifestOrphans(env.DB, body.pyramid, { limit: body.limit, dryRun: body.dry_run }), env);
				}
				if (body.op === 'drop') {
					if (!body.pyramid) return errorResponse('pyramid required', 400, env);
					const res = await dropPyramidRows(env.DB, body.pyramid, { limit: body.limit, dryRun: body.dry_run });
					console.log(`registry: drop ${JSON.stringify(res)}`);
					return jsonResponse(res, env);
				}
				if (body.op === 'manifest_compact') {
					if (!body.pyramid) return errorResponse('pyramid required', 400, env);
					const t0 = performance.now();
					const res = await compactManifestKeys(env.DB, body.pyramid, { after: body.after, limit: body.limit, dryRun: body.dry_run });
					return jsonResponse({ ...res, ms: Math.round(performance.now() - t0) }, env);
				}
				if (body.op === 'manifest_fill') {
					if (!body.pyramid || !body.key) return errorResponse('pyramid + key required', 400, env);
					const t0 = performance.now();
					const storage = retryingStorage(r2Storage(env.R2));
					const cellCol = body.pyramid.startsWith('avail') ? 's2_cell' : 'cell';
					const res = await backfillManifestKey(env.DB, storage, body.pyramid, body.key, cellCol);
					return jsonResponse({ ...res, ms: Math.round(performance.now() - t0) }, env);
				}
				// Row-group index ops (`rg_index.ts`; `ctbk gbfs rgi`).
				if (body.op === 'rgi_schema') {
					return jsonResponse({ statements: await createRgIndexTables(env.DB) }, env);
				}
				if (body.op === 'rgi_fill') {
					if (!body.key) return errorResponse('key required', 400, env);
					const res = await fillRgIndexKey(env.DB, retryingStorage(r2Storage(env.R2)), body.key);
					console.log(`registry: rgi_fill ${JSON.stringify(res)}`);
					return jsonResponse(res, env);
				}
				if (body.op === 'rgi_prune') {
					const keys = await rgIndex(env.DB).pruneOrphans({ shardsTable: 'pyramid_shards', limit: body.limit ?? 25 });
					return jsonResponse({ pruned: keys }, env);
				}
				if (body.op === 'rgi_status') {
					return jsonResponse({ prefixes: await rgIndexStatus(env.DB) }, env);
				}
				if (body.op === 'rgi_pending') {
					if (!Array.isArray(body.pyramids) || !body.pyramids.length) return errorResponse('pyramids required', 400, env);
					return jsonResponse({ keys: await rgIndexPending(env.DB, body.pyramids) }, env);
				}
				return errorResponse(`unknown op ${body.op}`, 400, env);
			} catch (err: any) {
				return errorResponse(err.message ?? 'registry proxy failed', 500, env);
			}
		}

		if (url.pathname === '/api/health/card.png') {
			const cardUrl = new URL(url.pathname, url.origin);
			cardUrl.searchParams.set('minute', String(Math.floor(Date.now() / 60_000)));
			const cacheKey = new Request(cardUrl);
			const cached = await caches.default.match(cacheKey);
			if (cached) return cached;
			// Share-card requests read the already persisted snapshot only. They
			// cannot trigger inventory scans or minutely health writes.
			const obj = await env.R2.get('health/snapshot.json');
			if (!obj) return errorResponse('Health snapshot not available', 503, env);
			const snapshot = await obj.json<import('./health').HealthSnapshot>();
			const { healthCardSvg } = await import('../../../www/src/lib/healthCard');
			const { rasterizeSvg } = await import('./og');
			const response = new Response(await rasterizeSvg(healthCardSvg(snapshot)) as BodyInit, {
				headers: { ...corsHeaders(env), 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=60' },
			});
			ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
			return response;
		}

		// /api/coverage?from=&to=[&counts=1] and /api/coverage/<day> — fleet-wide
		// observed-minute coverage from the empty-bitmap builder's per-day docs
		// (`empty-v1p/coverage/<day>.json`; see ./coverage.ts). Past days are
		// immutable, so cache for a day; a range ending today (no doc yet) lists
		// it under `missing`.
		const coverageDayMatch = url.pathname.match(/^\/api\/coverage\/(\d{4}-\d{2}-\d{2})$/);
		if (url.pathname === '/api/coverage' || coverageDayMatch) {
			try {
				const getDoc = async (key: string): Promise<CoverageDay | null> => {
					const obj = await env.R2.get(key);
					return obj ? ((await obj.json()) as CoverageDay) : null;
				};
				if (coverageDayMatch) {
					const day = coverageDayMatch[1];
					if (!isDay(day)) return errorResponse(`bad day: ${day}`, 400, env);
					const doc = await getDoc(coverageKey(day));
					if (!doc) return errorResponse(`no coverage for ${day}`, 404, env);
					return jsonResponse(doc, env, { headers: { 'Cache-Control': 'public, max-age=86400' } });
				}
				const dflt = defaultCoverageRange();
				const from = url.searchParams.get('from') ?? dflt.from;
				const to = url.searchParams.get('to') ?? dflt.to;
				const withCounts = url.searchParams.get('counts') === '1';
				const range = await coverageRange(getDoc, from, to, withCounts);
				// Closed ranges are stable day to day, but docs do get regenerated
				// (`ctbk gbfs empty coverage`), so don't cache them for a day.
				const maxAge = range.missing.length ? 300 : 3600;
				return jsonResponse(range, env, { headers: { 'Cache-Control': `public, max-age=${maxAge}` } });
			} catch (err: any) {
				return errorResponse(err.message ?? 'coverage failed', 400, env);
			}
		}

		// /api/empty?reduce=series&from=&to=[&bin=minute|hour|day][&station=<uuid>…]
		// — condition (empty/full) station counts over time from the empty-bitmap
		// planes (`empty-v1p/planes`; see ./empty.ts + specs/avail-empty-bitmaps.md).
		// No `station` ⇒ all stations (homepage/citywide); one or more ⇒ that subset
		// (same read path, K = 1 / few / all). The reduction runs over the streamed
		// shard columns, so response size is O(#buckets), not O(#stations). Closed
		// ranges are immutable (past days never rewritten) → cache a day.
		if (url.pathname === '/api/empty') {
			try {
				const reduce = url.searchParams.get('reduce') ?? 'series';
				if (reduce !== 'series') return errorResponse(`unsupported reduce=${reduce} (only 'series' so far)`, 400, env);
				const dflt = defaultCoverageRange();
				const from = url.searchParams.get('from') ?? dflt.from;
				const to = url.searchParams.get('to') ?? dflt.to;
				const binParam = url.searchParams.get('bin');
				const bin: Bin = binParam === 'minute' || binParam === 'hour' || binParam === 'day' ? binParam : autoBin(from, to);
				const stations = url.searchParams.getAll('station');
				const vocab = await loadEmptyVocab(env.R2);
				const open: OpenShard = (key) => r2Shard(env.R2, key);
				const result = await readSeries(open, vocab, { from, to, bin, stations });
				const maxAge = to < todayUtc() ? 86400 : 300;
				return jsonResponse(result, env, { headers: { 'Cache-Control': `public, max-age=${maxAge}` } });
			} catch (err: any) {
				return errorResponse(err.message ?? 'empty query failed', 400, env);
			}
		}

		if (url.pathname === '/api/health') {
			try {
				const live = url.searchParams.get('live') === '1';
				if (!live) {
					const cached = await readCachedHealthSnapshot(env.R2);
					if (cached) {
						return jsonResponse(publicHealthSnapshot(cached), env, { headers: { 'X-Health-Cache': 'HIT' } });
					}
				}
				const snapshot = await computeAndStoreHealthSnapshot(env.R2, env.DB);
				return jsonResponse(publicHealthSnapshot(snapshot), env, { headers: { 'X-Health-Cache': 'MISS' } });
			} catch (err: any) {
				return errorResponse(err.message ?? 'health snapshot failed', 500, env);
			}
		}

		// /api/avail-v3[/cells] — pyrmts-geo serving (avail-v3/<tier> paths,
		// unified min-cover ladder, S2-keyed at levels 10..15; inventory-
		// driven planning). Supports `cells=`+`cells.exclude=` station-set
		// covers (same contract as `/api/rides-v3`). See
		// `specs/avail-pyramid-v3-s2.md`.
		//
		// Edge cache: mirrors the rides-* / totals pattern — past-only
		// windows are immutable (min-cover consolidation supersedes tiles
		// but never changes the aggregates they roll up to) → 24h; windows
		// touching now get 60s (cron write slack). This is the default
		// station-chart path since the `availSrc=v3` flip, so repeat loads
		// go from ~1.3 s to ~edge-cache-instant.
		if (url.pathname === '/api/avail-v3' || url.pathname === '/api/avail-v3/cells') {
			const cellsRoute = url.pathname.endsWith('/cells');
			const tStart = performance.now();
			const colo = requestColo(request);
			const perf = (status: number, cacheStatus: PerfCache, error?: string) => env.PERF?.writeDataPoint(perfDataPoint({
				route: `/api/avail-v3${cellsRoute ? '/cells' : ''}`, colo, status, cache: cacheStatus, ms: performance.now() - tStart, url, error, deployEnv: env.DEPLOY_ENV,
			}));
			const cache = caches.default;
			// Round a now-touching `to` DOWN to the last closed 5-min
			// boundary (the ladder's finest shard span): every request in
			// the same window then shares one cache entry, and the content
			// is identical anyway — trailing partial bins aren't rendered,
			// and the live edge rides `/api/stations/:id/today`, not this
			// route. Past-only windows pass through untouched (immutable).
			{
				const toRaw = url.searchParams.get('to');
				const toMs = toRaw ? Date.parse(toRaw) : NaN;
				const boundary = Math.floor(Date.now() / 300_000) * 300_000;
				if (Number.isFinite(toMs) && toMs > boundary) {
					url.searchParams.set('to', new Date(boundary).toISOString());
					request = new Request(url.toString(), request);
				}
			}
			// Fold the RESOLVED pyramid into the cache key: implicit-default
			// requests then rotate to fresh entries when `DEFAULT_PYRAMID`
			// flips (otherwise the old default's 24h-immutable payloads keep
			// serving under the unchanged URL key). Likewise the repair
			// generation (invalidation-journal mtime): shard repairs rotate
			// affected entries, so past-only windows can stay 24h-immutable
			// without ever serving pre-repair content past the journal prune.
			const cacheUrl = new URL(url.toString());
			if (!cacheUrl.searchParams.has('pyramid')) cacheUrl.searchParams.set('pyramid', DEFAULT_PYRAMID);
			cacheUrl.searchParams.set('gen', await repairGeneration(env.R2, cacheUrl.searchParams.get('pyramid')!));
			const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
			const hit = await cache.match(cacheKey);
			if (hit) {
				const headers = new Headers(hit.headers);
				headers.set('X-Cache', 'HIT');
				perf(hit.status, 'hit');
				return new Response(hit.body, { status: hit.status, headers });
			}
			let resp: Response;
			try {
				resp = cellsRoute
					? await serveAvailV3Cells(env.R2, env.DB, request, env.CORS_ORIGIN ?? '*', (p) => ctx.waitUntil(p))
					: await serveAvailV3(env.R2, env.DB, request, env.CORS_ORIGIN ?? '*', (p) => ctx.waitUntil(p));
			} catch (err: any) {
				const msg = err.message ?? `avail-v3${cellsRoute ? '/cells' : ''} error`;
				perf(500, 'error', msg);
				return errorResponse(msg, 500, env);
			}
			perf(resp.status, 'miss');
			if (resp.ok) {
				// `to` exclusive — past-only iff `to` ≤ now − 5min (cron
				// slack). Now-touching windows were rounded to the last closed
				// 5-min boundary above, so the live entry's KEY rotates each
				// window; max-age=300 just bounds the orphaned entry's storage
				// (correctness rides the key, not the TTL).
				const toRaw = url.searchParams.get('to');
				const toMs = toRaw ? Date.parse(toRaw) : NaN;
				const isPast = Number.isFinite(toMs) && toMs <= Date.now() - 300_000;
				const cacheControl = isPast
					? 'public, max-age=86400, immutable'
					: 'public, max-age=300';
				const headers = new Headers(resp.headers);
				headers.set('Cache-Control', cacheControl);
				// Debug/metrics surface (www's DbgPanel): which pyramid the
				// request resolved to (implicit-default included) + worker
				// wall time. Cache HITs replay the stored values — right,
				// since X-Cache distinguishes. Expose-Headers is required
				// for the cross-origin FE to read any of these.
				headers.set('X-Pyramid', cacheUrl.searchParams.get('pyramid')!);
				headers.set('Server-Timing', `worker;dur=${Math.round(performance.now() - tStart)}`);
				headers.set('Access-Control-Expose-Headers', 'X-Cache, X-Pyramid, Server-Timing');
				resp = new Response(resp.body, { status: resp.status, headers });
				ctx.waitUntil(cache.put(cacheKey, resp.clone()));
			}
			return resp;
		}

		// /api/rides[/cells] — pyrmts-geo serving of the re-keyed rides pyramids
		// `rides/{start,end}/…` (raw-id leaves + materialized `c:` rollups;
		// canonical by default, `?raw=1` audit — `specs/rides-rekey.md`,
		// `rides_v1.ts`).
		const ridesMatch = url.pathname.match(/^\/api\/rides(\/cells)?$/);
		if (ridesMatch) {
			const variant = RIDES;
			const route = `/api/${variant.prefix}`;
			const cellsRoute = !!ridesMatch[1];
			const tStart = performance.now();
			const perf = (status: number, cacheStatus: PerfCache, error?: string) => env.PERF?.writeDataPoint(perfDataPoint({
				route: `${route}${cellsRoute ? '/cells' : ''}`, colo: requestColo(request), status, cache: cacheStatus, ms: performance.now() - tStart, url, error, deployEnv: env.DEPLOY_ENV,
			}));
			// Edge cache: rides-* cold queries are O(seconds) since they
			// fan out to many R2 GETs + decode + filter + stitch. Mirroring
			// the /api/totals pattern (`index.ts:1232-1280`): past-only
			// windows are immutable → 24h cache; queries that touch the
			// current month get 60s (cron lag + cascade write slack).
			const cache = caches.default;
			// `RIDES_CACHE_GEN` (a var) rotates every cached rides response —
			// bump it when a data cutover swaps what past-only windows hold
			// (their 24h `immutable` entries otherwise outlive the swap).
			const cacheUrl = new URL(url.toString());
			if (env.RIDES_CACHE_GEN) cacheUrl.searchParams.set('cache_gen', env.RIDES_CACHE_GEN);
			const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
			const hit = await cache.match(cacheKey);
			if (hit) {
				const headers = new Headers(hit.headers);
				headers.set('X-Cache', 'HIT');
				perf(hit.status, 'hit');
				return new Response(hit.body, { status: hit.status, headers });
			}
			let resp: Response;
			try {
				// Inventory-driven (D1 `pyramid_shards`) — see rides_v1.ts.
				resp = await serveRides(variant, env.R2, env.DB, request, env.CORS_ORIGIN ?? '*', cellsRoute, (p) => ctx.waitUntil(p));
			} catch (err: any) {
				const msg = err.message ?? `${variant.prefix} error`;
				perf(500, 'error', msg);
				return errorResponse(msg, 500, env);
			}
			perf(resp.status, 'miss');
			if (resp.ok) {
				// `to` exclusive — past-only iff `to` ≤ now − 5min (cron slack).
				// Rides data lands MONTHLY (tripdata drops), so even windows
				// touching "now" only change when a new month is ingested —
				// 1h staleness on live windows is invisible, and the longer
				// TTL keeps repeat wide-window queries (expensive: multi-MB
				// footer parses) on the edge cache instead of the worker.
				const toRaw = url.searchParams.get('to');
				const toMs = toRaw ? Date.parse(toRaw) : NaN;
				const isPast = Number.isFinite(toMs) && toMs <= Date.now() - 300_000;
				const cacheControl = isPast
					? 'public, max-age=86400, immutable'
					: 'public, max-age=3600';
				const headers = new Headers(resp.headers);
				headers.set('Cache-Control', cacheControl);
				resp = new Response(resp.body, { status: resp.status, headers });
				ctx.waitUntil(cache.put(cacheKey, resp.clone()));
			}
			return resp;
		}

		// /api/tl — timelapse frame chunks from the time-first `rides-tl`
		// pyramids (`tl.ts`, `specs/timelapse-map.md`). Same edge-cache shape
		// as `/api/rides`: `serveTl` sets `Cache-Control` (closed chunks
		// immutable, tip chunks 1h), the key folds in `RIDES_CACHE_GEN` and
		// the prefix.
		if (url.pathname === '/api/tl') {
			const prefix = env.TL_PREFIX || 'rides-tl';
			const tStart = performance.now();
			const perf = (status: number, cacheStatus: PerfCache, error?: string) => env.PERF?.writeDataPoint(perfDataPoint({
				route: '/api/tl', colo: requestColo(request), status, cache: cacheStatus, ms: performance.now() - tStart, url, error, deployEnv: env.DEPLOY_ENV,
			}));
			const cache = caches.default;
			const cacheUrl = new URL(url.toString());
			if (env.RIDES_CACHE_GEN) cacheUrl.searchParams.set('cache_gen', env.RIDES_CACHE_GEN);
			cacheUrl.searchParams.set('tl_prefix', prefix);
			const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
			const hit = await cache.match(cacheKey);
			if (hit) {
				const headers = new Headers(hit.headers);
				headers.set('X-Cache', 'HIT');
				perf(hit.status, 'hit');
				return new Response(hit.body, { status: hit.status, headers });
			}
			const storage = env.TL_HTTP_BASE ? httpStorage(env.TL_HTTP_BASE) : retryingStorage(r2Storage(env.R2));
			let resp: Response;
			try {
				resp = await serveTl(storage, request, env.CORS_ORIGIN ?? '*', {
					prefix,
					canonicalized: env.TL_CANONICALIZED === '1',
				});
			} catch (err: any) {
				const msg = err.message ?? 'tl error';
				perf(500, 'error', msg);
				return errorResponse(msg, 500, env);
			}
			perf(resp.status, 'miss');
			if (resp.ok) ctx.waitUntil(cache.put(cacheKey, resp.clone()));
			return resp;
		}

		// /api/query — unified multi-scale time-series (trips + availability).
		// See planQuery() above + specs/multiscale-timeseries-backend.md.
		if (url.pathname === '/api/query') {
			let q: QueryInput;
			try {
				q = parseQueryParams(url.searchParams);
			} catch (err: any) {
				return errorResponse(err.message ?? 'invalid query', 400, env);
			}
			let plan: QueryPlan;
			try {
				plan = planQuery(q);
			} catch (err: any) {
				return errorResponse(err.message ?? 'plan failed', 400, env);
			}
			const { rows, missing } = await executeQuery(env.R2, q, plan);
			// If every planned file is missing, surface 404 so the client can
			// distinguish "no data yet" from "empty window".
			if (missing.length === plan.paths.length && plan.paths.length > 0) {
				return jsonResponse({
					error: 'no data',
					tier: plan.tier,
					binMs: plan.binMs,
					paths: plan.paths,
					missing,
				}, env, { status: 404 });
			}
			return jsonResponse({
				kind: q.kind,
				tier: plan.tier,
				binMs: plan.binMs,
				mode: plan.mode,
				paths: plan.paths,
				missing,
				rows,
			}, env);
		}

		// /api/totals — windowed totals over monoid-aggregable metrics. trips path
		// only for now; availability returns 501 pending histogram-schema EDA
		// (see specs/multiscale-timeseries-backend.md § "Open EDA").
		if (url.pathname === '/api/totals') {
			let p: TotalsParams;
			try {
				p = parseTotalsParams(url.searchParams);
			} catch (err: any) {
				return errorResponse(err.message ?? 'invalid query', 400, env);
			}
			// Explicit edge cache: Workers don't auto-cache their generated
			// responses, but the avail-totals path is expensive (~7s for a
			// 7-day station query). With a 60s TTL, the first user pays the
			// cost; everyone else sees ~10ms.
			const cache = caches.default;
			const cacheKey = new Request(url.toString(), { method: 'GET' });
			const hit = await cache.match(cacheKey);
			if (hit) {
				const headers = new Headers(hit.headers);
				headers.set('X-Cache', 'HIT');
				return new Response(hit.body, { status: hit.status, headers });
			}
			// NOTE: the availability arm is legacy/zero-traffic since the FE's
			// `availSrc=v3` default flip (station charts hit `/api/avail-v3`
			// directly). Kept serving for stale bundles / external callers;
			// slated for removal in the phase-3 cleanup once traffic is nil.
			const result = p.kind === 'availability'
				? await executeAvailTotalsQuery(env.R2, p)
				: await executeTotalsQuery(env.R2, p);
			// Closed-window responses are immutable: underlying parquet shards
			// for any (from, to) entirely in the past don't change. Cache them
			// for 24h on both browser and edge — repeat loads / pan-into-window
			// hits go to disk cache (~0 latency) instead of recomputing.
			// 5-min slack covers cron lag + cascade-compactor write latency.
			const nowS = Date.now() / 1000;
			const cacheControl = p.toS < nowS - 300
				? 'public, max-age=86400, immutable'
				: 'public, max-age=60';
			const resp = jsonResponse(result, env, { headers: { 'Cache-Control': cacheControl } });
			ctx.waitUntil(cache.put(cacheKey, resp.clone()));
			return resp;
		}

		// /api/trips — paginated raw-rides table per station (see specs/multiscale-timeseries-backend.md
		// § "Paginated raw-rides table per station"). Reads `trips/stations/<short_name>.parquet`.
		// (Was `/api/rides`, which is now the re-keyed rides pyramid route.)
		if (url.pathname === '/api/trips') {
			let q: RidesParams;
			try {
				q = parseRidesParams(url.searchParams);
			} catch (err: any) {
				return errorResponse(err.message ?? 'invalid query', 400, env);
			}
			const result = await executeRidesQuery(env.R2, q);
			if (result === null) {
				return jsonResponse({
					error: 'no data',
					path: ridesStationKey(q.station),
				}, env, { status: 404 });
			}
			return jsonResponse(result, env);
		}

		// /og/s/:slug.png — dynamic per-station og:image (satori-rendered
		// share card with a live 7d availability sparkline; see `og.ts`).
		// Referenced from per-station HTML stubs' `og:image` meta.
		// Stale-while-revalidate: entries live 7d in the edge cache with
		// an `X-Rendered-At` stamp; hits older than 1h serve immediately
		// and re-render in the background (`ctx.waitUntil`), so only the
		// very first request per station per colo pays the ~1-1.5s render
		// (matters for crawlers with short preview-fetch timeouts).
		const ogMatch = url.pathname.match(/^\/og\/s\/([a-z0-9+-]+)\.png$/);
		if (ogMatch) {
			const cache = caches.default;
			const cacheKey = new Request(url.toString(), { method: 'GET' });
			const OG_FRESH_MS = 3600_000;
			// Render + cache (long edge TTL; the client-facing copy below
			// carries its own shorter Cache-Control). Non-ok renders
			// (unknown slug) pass through uncached.
			const render = async (): Promise<Response> => {
				const { serveStationOg } = await import('./og');
				const resp = await serveStationOg(env.R2, env.DB, ogMatch[1]!);
				if (!resp.ok) return resp;
				const headers = new Headers(resp.headers);
				headers.set('Cache-Control', 'public, max-age=604800');
				headers.set('X-Rendered-At', String(Date.now()));
				const cached = new Response(resp.body, { status: resp.status, headers });
				await cache.put(cacheKey, cached.clone());
				return cached;
			};
			const clientCopy = (resp: Response, xCache: string): Response => {
				const headers = new Headers(resp.headers);
				headers.set('Cache-Control', 'public, max-age=3600');
				headers.set('X-Cache', xCache);
				return new Response(resp.body, { status: resp.status, headers });
			};
			const hit = await cache.match(cacheKey);
			if (hit) {
				const renderedAt = Number(hit.headers.get('X-Rendered-At') ?? 0);
				if (Date.now() - renderedAt > OG_FRESH_MS) {
					ctx.waitUntil(render().catch(() => {}));
				}
				return clientCopy(hit, 'HIT');
			}
			try {
				return clientCopy(await render(), 'MISS');
			} catch (err: any) {
				return errorResponse(err.message ?? 'og render error', 500, env);
			}
		}

		// /api/stations/slugs — all slugged stations, for build-time og:image
		// stub generation in www (one row per station page to emit).
		if (url.pathname === '/api/stations/slugs') {
			const { results } = await env.DB.prepare(
				`SELECT slug, short_name, name, capacity, station_type, first_seen, last_seen, in_gbfs,
				        (SELECT GROUP_CONCAT(alias, ' ') FROM station_slug_aliases a WHERE a.short_name = s.short_name) AS aliases
				 FROM stations s WHERE slug IS NOT NULL ORDER BY slug`
			).all();
			return jsonResponse({ stations: results }, env, {
				headers: { 'Cache-Control': 'public, max-age=3600' },
			});
		}

		// /api/stations/:id/info — accepts slug, UUID, or short_name
		const infoMatch = url.pathname.match(/^\/api\/stations\/([^/]+)\/info$/);
		if (infoMatch) {
			const id = decodeURIComponent(infoMatch[1]);
			const result = await lookupStation(env.DB, id);
			if (!result) return errorResponse(`Station not found: ${id}`, 404, env);
			return jsonResponse(result, env);
		}

		// /api/stations/:id/today?since=<polled_at>  — incremental rows since the last poll
		const todayMatch = url.pathname.match(/^\/api\/stations\/([^/]+)\/today$/);
		if (todayMatch) {
			const id = decodeURIComponent(todayMatch[1]);
			const gbfsId = await resolveToGbfsId(env.DB, id);
			if (!gbfsId) return errorResponse(`Station not found: ${id}`, 404, env);
			const dateStr = todayUtc();
			const sinceStr = url.searchParams.get('since');
			const since = sinceStr ? parseInt(sinceStr, 10) : null;
			const [rows, capacity] = await Promise.all([
				getStationDay(env.R2, gbfsId, dateStr, since),
				getStationCapacity(env.DB, gbfsId),
			]);
			// `last_polled_at` = max polled_at across the returned rows, for client-side smart-polling.
			const lastPolledAt = rows.length
				? Math.max(...(rows as { polled_at: number }[]).map((r) => r.polled_at))
				: since;
			return jsonResponse({
				station_id: gbfsId,
				date: dateStr,
				capacity,
				rows,
				last_polled_at: lastPolledAt,
			}, env, {
				// Shorter cache for incremental; full /today still gets the 1-min default
				headers: since !== null
					? { 'Cache-Control': 'public, max-age=5' }
					: {},
			});
		}

		// /api/stations/:id/trips — monthly trip aggregates (start + end side)
		// Returns rows in homepage `Row` shape (Year/Month/Count/Duration/Region/...)
		// plus an `is_start` boolean. Frontend filters/groups as needed.
		const tripsMatch = url.pathname.match(/^\/api\/stations\/([^/]+)\/trips$/);
		if (tripsMatch) {
			const id = decodeURIComponent(tripsMatch[1]);
			const station = await lookupStation(env.DB, id);
			if (!station) return errorResponse(`Station not found: ${id}`, 404, env);
			const shortName = station.short_name as string;

			const result = await env.DB.prepare(
				`SELECT ym, is_start, region, gender, user_type, bike_type, trips, duration_s
				 FROM station_trips_monthly
				 WHERE short_name = ?
				 ORDER BY ym, is_start`
			).bind(shortName).all();

			// Reshape to homepage Row format
			const rows = (result.results as any[]).map((r) => ({
				Year: parseInt(r.ym.slice(0, 4), 10),
				Month: parseInt(r.ym.slice(4, 6), 10),
				Count: r.trips,
				Duration: r.duration_s,
				Region: r.region,
				'User Type': r.user_type,
				Gender: r.gender,
				'Rideable Type': r.bike_type,
				is_start: r.is_start === 1,
			}));

			return jsonResponse({
				station_id: shortName,
				short_name: shortName,
				slug: station.slug,
				rows,
			}, env, {
				headers: { 'Cache-Control': 'public, max-age=86400' },  // 1 day
			});
		}

		// /api/stations/:id/range?date=YYYY-MM-DD        (single day)
		//                        ?from=<unix_s>&to=<unix_s>  (time window)
		const rangeMatch = url.pathname.match(/^\/api\/stations\/([^/]+)\/range$/);
		if (rangeMatch) {
			const id = decodeURIComponent(rangeMatch[1]);
			const gbfsId = await resolveToGbfsId(env.DB, id);
			if (!gbfsId) return errorResponse(`Station not found: ${id}`, 404, env);

			const fromParam = url.searchParams.get('from');
			const toParam = url.searchParams.get('to');
			if (fromParam !== null || toParam !== null) {
				const fromS = fromParam !== null ? parseInt(fromParam, 10) : NaN;
				const toS = toParam !== null ? parseInt(toParam, 10) : Math.floor(Date.now() / 1000);
				if (!Number.isFinite(fromS) || !Number.isFinite(toS) || fromS > toS) {
					return errorResponse(`Invalid from/to: from=${fromParam} to=${toParam}`, 400, env);
				}
				const maxSpanDays = 62;
				if ((toS - fromS) / 86400 > maxSpanDays) {
					return errorResponse(`Range exceeds ${maxSpanDays} days`, 400, env);
				}
				const sinceParam = url.searchParams.get('since');
				const since = sinceParam !== null ? parseInt(sinceParam, 10) : null;
				if (sinceParam !== null && !Number.isFinite(since)) {
					return errorResponse(`Invalid since: ${sinceParam}`, 400, env);
				}
				const [rows, capacity] = await Promise.all([
					getStationRange(env.R2, gbfsId, fromS, toS, since),
					getStationCapacity(env.DB, gbfsId),
				]);
				const lastPolledAt = rows.length
					? Math.max(...(rows as { polled_at: number }[]).map((r) => r.polled_at))
					: since;
				return jsonResponse({
					station_id: gbfsId,
					from: fromS,
					to: toS,
					capacity,
					rows,
					last_polled_at: lastPolledAt,
				}, env, {
					headers: since !== null
						? { 'Cache-Control': 'public, max-age=5' }
						: {},
				});
			}

			const dateStr = url.searchParams.get('date') ?? todayUtc();
			if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
				return errorResponse(`Invalid date: ${dateStr} (expected YYYY-MM-DD)`, 400, env);
			}
			// Route through `getStationRange` so non-today dates use the efficient
			// per-station monthly parquet (single-file read) instead of 24 hourly
			// h1 shards. `getStationRange` falls back to h1 shards only for today.
			const dayStartS = Math.floor(new Date(dateStr + 'T00:00:00Z').getTime() / 1000);
			const dayEndS = dayStartS + 86400 - 1;
			const [rows, capacity] = await Promise.all([
				getStationRange(env.R2, gbfsId, dayStartS, dayEndS),
				getStationCapacity(env.DB, gbfsId),
			]);
			return jsonResponse({ station_id: gbfsId, date: dateStr, capacity, rows }, env);
		}

		// /api/files/* — generic R2 browser via @rdub/file-tree. PoC for the
		// new shared package; will back the GBFS health page's tree-view.
		if (url.pathname.startsWith('/api/files/')) {
			const handlers = createHandlers(
				R2Store(env.R2, {
					prefixes: ['gbfs/', 'avail/', 'avail-v6/', 'smg-v1/', 'rides-v5/', 'rides/', 'stations/', 'normalized/'],
					publicBaseUrl: env.R2_PUBLIC_BASE_URL,
					presign: {
						endpoint: env.R2_S3_ENDPOINT,
						bucket: env.R2_BUCKET_NAME,
						accessKeyId: env.R2_ACCESS_KEY_ID,
						secretAccessKey: env.R2_SECRET_ACCESS_KEY,
					},
				}),
				{ basePath: '/api/files', corsOrigin: env.CORS_ORIGIN ?? '*' },
			);
			const resp = await handlers.handle(request);
			if (resp) {
				const headers = new Headers(resp.headers);
				const ch = corsHeaders(env);
				for (const k of Object.keys(ch)) headers.set(k, (ch as Record<string, string>)[k]);
				return new Response(resp.body, { status: resp.status, headers });
			}
		}

		return errorResponse('Not found', 404, env);
	},

	/** Scheduled handler — every-minute cron: refresh the /api/health
	 *  snapshot cache, reconcile shard registrations, then evaluate Slack
	 *  alert rules (idempotent — only posts on state change). */
	async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		configureServe(env);
		// Inventory is decorative/historical; refresh independently so its
		// latency or failure cannot block minute coverage checks and alerts.
		if (shouldRefreshHealthInventory(event.scheduledTime)) {
			ctx.waitUntil(refreshHealthInventory(env.R2, env.DB)
				.catch((err) => console.error('health-inventory cron error:', err?.message ?? err)));
		}
		// Registration reconcile: register any ladder shard that exists on
		// R2 but is missing from `pyramid_shards`. Shard *objects* are the
		// source of truth (R2 is never forked); registration rows can go
		// missing via write-then-die or the 2026-07-28 D1 split-brain
		// (Lambda-entry-colo writes landing in a divergent DO instance).
		// Running here — inside CF, on the binding path that serves reads —
		// makes the stack self-healing with no external driver: every slot
		// hourly, the avail-v6 tip each minute.
		ctx.waitUntil(
			reconcileRegistry(env, shouldRefreshHealthInventory(event.scheduledTime))
				.catch((err) => console.error('registry-reconcile cron error:', err?.message ?? err)),
		);
		// Refresh narrow live checks every minute, merging hourly inventory.
		ctx.waitUntil(
			computeAndStoreHealthSnapshot(env.R2, env.DB)
				.catch((err) => console.error('health-snapshot cron error:', err?.message ?? err)),
		);
		if (!env.SLACK_BOT_TOKEN) {
			console.log('alerts: SLACK_BOT_TOKEN not set; skipping');
			return;
		}
		// A failing run leaves `/api/health`'s `alerts.ranAt` heartbeat stale,
		// which the `health-watchdog` GHA (outside this worker) reports.
		ctx.waitUntil(
			runAlerts(env.R2, env.SLACK_BOT_TOKEN, undefined, env.DB)
				.catch((err) => console.error('alerts cron error:', err?.message ?? err)),
		);
	},
};

/** D1 rows a minute's tick may read, about 3× what it reads. Other minutes read ~2.9k (`stations`' `MAX(updated_at)`
 *  over its ~2.8k rows, plus the reconcile's tip lookups; `cron_ops.test.ts` pins 2,830). Minute 0 adds the hourly
 *  inventory and the full reconcile, which scan `pyramid_shards`: ~95k rows with production's ~91k registered shards
 *  (the test's seed has 21k, so it pins 26.6k). */
export const TICK_BUDGET = { hourly: 300_000, minutely: 10_000 };

/** D1 rows a request may read. `/api/registry` ops (registration, row-group index fills, manifest compaction,
 *  prunes, drops) scan by design. */
export function requestBudget(url: URL): number {
	return url.pathname === '/api/registry' ? Infinity : DEFAULT_ROWS_BUDGET;
}

export default {
	fetch: meterRowsRead(handlers.fetch, { bindings: ['DB'], budget: requestBudget }),
	scheduled: meterCronRowsRead(handlers.scheduled, {
		bindings: ['DB'],
		budget: ({ scheduledTime }) => (shouldRefreshHealthInventory(scheduledTime) ? TICK_BUDGET.hourly : TICK_BUDGET.minutely),
	}),
} satisfies ExportedHandler<Env>;
