import type { FeedObservation, FeedDaySummary, FeedDrift, FeedHealth, FeedCoverageDay, FeedCoverage, FeedGaps } from '../../../www/src/lib/feedHealth';
export type { FeedObservation, FeedDaySummary, FeedDrift, FeedHealth, FeedCoverageDay, FeedCoverage, FeedGaps } from '../../../www/src/lib/feedHealth';
/**
 * `/api/health` — GBFS pipeline health snapshot.
 *
 * One round-trip back to the page, replacing dozens of client-side
 * `/api/files/list` enumerations. Reads R2 via the worker's binding;
 * each subsection lists exactly the prefix(es) it needs.
 *
 * See `specs/gbfs-health-page.md` for the surfaced shape.
 */
import { ridesPyramidName } from './serve_config';
import type { Pyramid, Storage, Tier } from 'pyrmts';
import {
	computeAndStoreSnapshot,
	getBuildsHealth as cfwGetBuildsHealth,
	pyramidCover as cfwPyramidCover,
	readCachedSnapshot,
	type BuildProgress,
	type PyramidCoverStatus,
} from 'pyrmts-cfw';
import {
	extendFeedMinutes, extendH1, feedMinutesFromListings, feedObjects, h1FromListings, h1Health, mergeFeedMinutes, mergeH1,
	type FeedMinutes, type H1Hours, type HealthCarry,
} from './health_carry';

interface R2Object {
	key: string;
	uploaded: Date;
	size?: number;
}

interface R2ListResult {
	objects: R2Object[];
	delimitedPrefixes?: string[];
	truncated: boolean;
	cursor?: string;
}

/** Minimal R2 binding shape we need — keeps this module testable with
 *  any in-memory mock and avoids pulling in `@cloudflare/workers-types`. */
export interface HealthR2 {
	list(opts: {
		prefix?: string;
		delimiter?: string;
		cursor?: string;
		limit?: number;
	}): Promise<R2ListResult>;
	get(key: string): Promise<{ json<T = unknown>(): Promise<T> } | null>;
	put?(key: string, value: string): Promise<unknown>;
	/** With `head`, minute snapshots HEAD the keys that are new since the
	 *  last one (`health_carry.ts`) instead of listing day prefixes. */
	head?(key: string): Promise<{ uploaded: Date } | null>;
}

const US_POP_PREFIXES = new Set([
	'IAD', 'JFK', 'EWR', 'BOS', 'PHL', 'BWI', 'PIT', 'CLT', 'RDU', 'ATL', 'MIA', 'TPA', 'JAX', 'MCO',
	'ORD', 'DTW', 'CMH', 'IND', 'MSP', 'MCI', 'OMA', 'STL', 'BNA', 'MEM', 'DFW', 'IAH', 'AUS', 'SAT',
	'DEN', 'SLC', 'PHX', 'LAS', 'LAX', 'SFO', 'SJC', 'SEA', 'PDX', 'HIO', 'ANC', 'HNL',
]);

export function isUsPop(pop: string): boolean {
	return US_POP_PREFIXES.has(pop.slice(0, 3).toUpperCase());
}

export function summarizeFeedDay(date: string, series: FeedObservation[]): FeedDaySummary {
	const points = series.filter(([t]) => utcDate(new Date(t * 1000)) === date);
	const lags = points.map(([, lag]) => lag).sort((a, b) => a - b);
	const pops: Record<string, number> = {};
	for (const [, , pop] of points) if (pop) pops[pop] = (pops[pop] ?? 0) + 1;
	return {
		source: 'health-refresh',
		date,
		samples: points.length,
		p50S: lags[Math.floor(lags.length * 0.5)] ?? 0,
		p90S: lags[Math.floor(lags.length * 0.9)] ?? 0,
		overGenerationCount: lags.filter((lag) => lag >= 60).length,
		popSamples: Object.values(pops).reduce((n, count) => n + count, 0),
		nonUsSamples: Object.entries(pops).reduce((n, [pop, count]) => n + (isUsPop(pop) ? 0 : count), 0),
		pops,
	};
}

/** Compare timestamp-keyed observations. Keys from the backup are stamped by
 * its feed's ts, not its upload time; repeated stale payloads cannot fill new slots. */
export function classifyCoverage(
	primary: Set<string>,
	backup: Set<string>,
	date: string,
	settled: number,
	recentMinutes: string[],
	unexplained: string[] = [],
): FeedCoverage {
	const today: FeedCoverageDay = { date, settled, primary: 0, backup: 0, combined: 0, recovered: 0, hours: Array.from({ length: 24 }, () => [0, 0, 0, 0]) };
	const missing: string[] = [];
	for (let i = 0; i < settled; i++) {
		const label = `${date} ${minuteLabel(i).replace('-', ':')}`;
		const p = primary.has(label), b = backup.has(label);
		const hour = today.hours[Math.floor(i / 60)];
		hour[0]++; hour[1] += +p; hour[2] += +b; hour[3] += +(p || b);
		today.primary += +p; today.backup += +b; today.combined += +(p || b); today.recovered += +(!p && b);
		if (!p && !b) missing.push(label);
	}
	return {
		complete: true, today, missing,
		unexplained: unexplained.map((m) => `${date} ${m}`).filter((m) => missing.includes(m)),
		recent: {
			primary: recentMinutes.filter((m) => !primary.has(m)),
			backup: recentMinutes.filter((m) => !backup.has(m)),
			combined: recentMinutes.filter((m) => !primary.has(m) && !backup.has(m)),
		},
	};
}

const pad2 = (n: number) => n.toString().padStart(2, '0');
const minuteLabel = (i: number) => `${pad2(Math.floor(i / 60))}-${pad2(i % 60)}`;

/** Today's missing WAL minute slots, classified against the poller's per-tick
 *  heartbeats. A LU stamped in minute m stays live ~60s, into m+1, so ticks
 *  m and m+1 both sample it: a hole with both heartbeats present is a
 *  minute slot not observed despite running ticks (timestamp phase, upstream omission or
 *  stale cache), while a hole next to a missing heartbeat is one the poller may
 *  have missed — possible permanent loss. (Heartbeats prove a tick ran, not
 *  that it saw fresh data; sampling through a stale cache shows up as
 *  first-seen lag in `drift`, alerted separately.) */
/** `wal` / `heartbeats`: `HH-MM` labels present today. */
export function classifyFeedGaps(wal: Set<string>, heartbeats: Set<string>, settled: number): FeedGaps {
	let missing = 0;
	let cronSkips = 0;
	const unexplained: string[] = [];
	for (let i = 0; i < settled; i++) {
		const m = minuteLabel(i);
		if (!heartbeats.has(m)) cronSkips++;
		if (wal.has(m)) continue;
		missing++;
		// Tick m+1 is judged only once settled: an in-flight tick's heartbeat
		// may not have landed yet (crons start up to ~2 min late).
		const nextSkipped = i + 1 < settled && !heartbeats.has(minuteLabel(i + 1));
		if (!heartbeats.has(m) || nextSkipped) unexplained.push(m.replace('-', ':'));
	}
	return { settled, missing, unexplained, cronSkips };
}

/** Last `HH-MM` path segment (before the extension) of each key. */
function minuteLabels(objects: Array<{ key: string }>): Set<string> {
	return new Set(objects.map((o) => o.key.match(/(\d{2}-\d{2})\.\w+$/)?.[1]).filter((m): m is string => !!m));
}

export interface CompactionHealth {
	daily: { latestDate: string | null; count: number };
	hourly: { latestKey: string | null; todayCount: number };
}

export interface CascadeCell {
	agg: string;
	cons: string;
	shardCount: number;
	latestKey: string | null;
	latestUploadedAt: string | null;
}

export interface CascadeHealth {
	cells: CascadeCell[];
	expectedCells: Array<{ agg: string; cons: string; deployed: boolean }>;
}

// Pyramid-cover + build-progress health types and logic moved upstream
// (ops-adoption phase 4: pyrmts `specs/pyrmts-ops-adoption.md`) —
// re-exported so consumers (Health.tsx via the snapshot shape, alerts)
// keep importing from here.
export type {
	BuildLayer,
	BuildProgress,
	PyramidCoverRung,
	PyramidCoverSegment,
	PyramidCoverStatus,
	PyramidTierCoverStatus,
} from 'pyrmts-cfw';

export type PyramidsHealth = PyramidCoverStatus[];

export interface TripdataHealth {
	generatedAt: string | null;          // ISO-8601 from the refresher
	latestZip: string | null;            // e.g. "JC-202604-citibike-tripdata.zip"
	latestMonth: string | null;          // YYYYMM
	recentMonths: string[];              // last ~12 months found
	totalZips: number;
}

/** Freshness of the D1 `stations` table (the loader's daily
 *  `station_information` upsert). `lastUpdatedAt` is unix seconds. */
export interface StationsHealth {
	lastUpdatedAt: number | null;
}

/** Written by `runAlerts` every run (`ALERTS_HEARTBEAT_KEY`), surfaced here
 *  so an external watchdog can tell the alerter itself is alive and
 *  reaching Slack — the alerter can't report its own failure. */
export interface AlertsHeartbeat {
	ranAt: string;
	/** Transitions whose Slack sync failed on the last run (retried next run). */
	slackFailures: number;
	firing: string[];
}

export const ALERTS_HEARTBEAT_KEY = 'gbfs/alerts/heartbeat.json';

export interface HealthSnapshot {
	generatedAt: number;
	/** Hourly inventory freshness, independent of the minutely alert inputs.
	 *  Null on a new bucket until its first hourly refresh. */
	inventoryGeneratedAt?: number | null;
	feed: FeedHealth;
	compactions: CompactionHealth;
	cascade: CascadeHealth;
	pyramids: PyramidsHealth;
	/** The pyramid `/api/avail-v3` serves when no `?pyramid=` is given —
	 *  the FE renders it full-size and collapses the rest. */
	defaultPyramid?: string;
	tripdata: TripdataHealth | null;
	builds?: BuildProgress[];
	stations?: StationsHealth | null;
	alerts?: AlertsHeartbeat | null;
	/** Newest registered `period_end` (epoch ms) per watched pyramid — the
	 *  real fill tip, dust rungs included (cover `segments` only mark max-rung
	 *  boundaries `present`, so they lag by up to a max shard). */
	pyramidTips?: Record<string, number | null>;
	/** Serving D1 size (bytes; `meta.size_after`); the hard cap is 10 GB. */
	d1?: { sizeBytes: number | null };
	/** Which feed minutes and h1 shards exist, for the next snapshot to
	 *  extend. Internal: `publicHealthSnapshot` drops it. */
	carry?: HealthCarry;
}

/** A snapshot as `/api/health` serves it. */
export function publicHealthSnapshot(s: HealthSnapshot): Omit<HealthSnapshot, 'carry'> {
	const { carry: _, ...rest } = s;
	return rest;
}

/** Pyramids whose fill tip `alerts.ts` watches. */
export const WATCHED_PYRAMIDS = ['avail-v6', 'smg-v1', 'rides-start', 'rides-end'];

/** A watched pyramid's D1 registry name. `rides-{start,end}` are roles (the
 *  keys `pyramidTips` + the tip alerts use), resolved through
 *  `serve_config.ts` so a candidate registry name keeps the alert ids. */
export function watchedRegistryName(role: string): string {
	return role === 'rides-start' ? ridesPyramidName('start') : role === 'rides-end' ? ridesPyramidName('end') : role;
}

/** UTC-date + minute helpers — avoid Date methods that pull in locale. */
function utcDate(d: Date): string {
	return d.toISOString().slice(0, 10);
}
function dateAtOffset(daysBack: number): string {
	const d = new Date(Date.now() - daysBack * 86400_000);
	return utcDate(d);
}
function minutesElapsedTodayUtc(): number {
	const now = new Date();
	return now.getUTCHours() * 60 + now.getUTCMinutes() + 1;
}

/** List all objects under `prefix` (no delimiter); follow cursors up to
 *  `maxPages` so a too-wide prefix doesn't wedge the worker. Returns
 *  `truncated: true` if the cap was hit. */
async function listAll(
	r2: HealthR2,
	prefix: string,
	maxPages = 5,
): Promise<{ objects: R2Object[]; truncated: boolean }> {
	const out: R2Object[] = [];
	let cursor: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const result = await r2.list({ prefix, cursor, limit: 1000 });
		out.push(...result.objects);
		if (!result.truncated) {
			return { objects: out, truncated: false };
		}
		if (!result.cursor) return { objects: out, truncated: true };
		cursor = result.cursor;
	}
	return { objects: out, truncated: true };
}

/** Like `listAll` but with delimiter='/' so the result groups by
 *  next-segment. Returns both top-level objects and the synthesized
 *  dir prefixes. R2's 1000-key page cap applies to *raw scan keys*
 *  (including those under delimitedPrefixes), so even short-level
 *  listings may need cursor-follow when subtrees are large. */
async function listAllDelimited(
	r2: HealthR2,
	prefix: string,
	maxPages = 50,
): Promise<{ objects: R2Object[]; delimitedPrefixes: string[]; truncated: boolean }> {
	const objects: R2Object[] = [];
	const delimitedPrefixes = new Set<string>();
	let cursor: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const result = await r2.list({ prefix, delimiter: '/', cursor, limit: 1000 });
		objects.push(...result.objects);
		(result.delimitedPrefixes ?? []).forEach((p) => delimitedPrefixes.add(p));
		if (!result.truncated) {
			return { objects, delimitedPrefixes: [...delimitedPrefixes].sort(), truncated: false };
		}
		if (!result.cursor) return { objects, delimitedPrefixes: [...delimitedPrefixes].sort(), truncated: true };
		cursor = result.cursor;
	}
	return { objects, delimitedPrefixes: [...delimitedPrefixes].sort(), truncated: true };
}

export interface FeedHealthOpts {
	/** The hourly inventory's 7-day counts; without them all 7 days are listed. */
	cachedCounts?: FeedHealth['last7Days'];
	/** Which feed minutes the last snapshot saw (`health_carry.ts`). */
	base?: FeedMinutes;
	/** The last snapshot's feed health, whose drift series this one extends. */
	prev?: FeedHealth;
}

export async function getFeedHealth(r2: HealthR2, opts: FeedHealthOpts = {}): Promise<FeedHealth> {
	return (await feedHealth(r2, opts)).feed;
}

type Listing = { objects: R2Object[]; truncated: boolean };

/** Which feed minutes exist today and yesterday (all 7 days without
 *  `cachedCounts`): `base` extended by HEADs when it can be, else LISTs. */
async function feedListings(
	r2: HealthR2,
	dates: string[],
	cachedCounts: FeedHealth['last7Days'] | undefined,
	base: FeedMinutes | undefined,
): Promise<{ lists: Listing[]; heartbeats: Listing; backups: Listing[]; minutes: FeedMinutes }> {
	const now = Date.now();
	const extended = cachedCounts !== undefined && r2.head
		? await extendFeedMinutes({ head: r2.head.bind(r2) }, base, now)
		: null;
	if (extended) {
		const listing = (feed: 'status' | 'heartbeat' | 'probe', day: string) => ({ objects: feedObjects(extended, feed, day), truncated: !extended.complete });
		return {
			lists: dates.slice(0, 2).map((d) => listing('status', d)),
			heartbeats: listing('heartbeat', dates[0]),
			backups: dates.slice(0, 2).map((d) => listing('probe', d)),
			minutes: extended,
		};
	}
	// Parallel listing, each paginated: R2's list caps at 1000 raw keys per
	// page (wrangler-dev lower), and a full day has 1440 minute files.
	const liveDates = cachedCounts === undefined ? dates : dates.slice(0, 2);
	const [lists, heartbeats, backups] = await Promise.all([
		Promise.all(liveDates.map((date) => listAll(r2, `gbfs/status/${date}/`, 3))),
		listAll(r2, `gbfs/heartbeat/${dates[0]}/`, 3),
		Promise.all(dates.slice(0, 2).map((date) => listAll(r2, `gbfs/probe/v11/${date}/`, 3))),
	]);
	const minutes = feedMinutesFromListings({ status: lists.slice(0, 2), heartbeat: [heartbeats], probe: backups }, Math.floor(now / 60_000) * 60_000);
	return { lists, heartbeats, backups, minutes };
}

async function feedHealth(
	r2: HealthR2,
	{ cachedCounts, base, prev }: FeedHealthOpts,
): Promise<{ feed: FeedHealth; minutes: FeedMinutes }> {
	// Last 7 days (today + 6 prior), newest first.
	const dates: string[] = Array.from({ length: 7 }, (_, i) => dateAtOffset(i));
	const today = dates[0];
	const todayExpected = minutesElapsedTodayUtc();
	const { lists, heartbeats, backups, minutes } = await feedListings(r2, dates, cachedCounts, base);
	const todayCount = lists[0].objects.length;
	const counts = dates
		.map((date, i) => ({
			date,
			count: lists[i]?.objects.length ?? cachedCounts?.find((c) => c.date === date)?.count ?? 0,
			expected: date === today ? todayExpected : 1440,
		}))
		.reverse();

	// Newest WAL key across the window, not just today's: right after 00:00Z
	// today's prefix is empty, and a today-only lookup read as "no poll ever".
	let latestPoll: FeedHealth['latestPoll'] = null;
	const newest = lists.find((l) => l.objects.length > 0);
	if (newest) {
		const sorted = [...newest.objects].sort((a, b) => a.key.localeCompare(b.key));
		const latest = sorted[sorted.length - 1];
		const m = latest.key.match(/gbfs\/status\/(\d{4}-\d{2}-\d{2})\/(\d{2}-\d{2})\.json$/);
		if (m) {
			latestPoll = {
				key: latest.key,
				date: m[1],
				time: m[2].replace('-', ':'),
				uploadedAt: latest.uploaded.toISOString(),
			};
		}
	}

	const { drift, observed } = await getFeedDrift(r2, latestPoll?.key ?? null, prev?.drift?.series ?? []);

	const gaps = classifyFeedGaps(minuteLabels(lists[0].objects), minuteLabels(heartbeats.objects), Math.max(0, todayExpected - 2));

	const labels = (pages: typeof lists) => new Set(pages.flatMap((l) => l.objects.flatMap((o) => {
		const m = o.key.match(/(\d{4}-\d{2}-\d{2})\/(\d{2})-(\d{2})\.json$/);
		return m ? [`${m[1]} ${m[2]}:${m[3]}`] : [];
	})));
	const primaryLabels = labels(lists.slice(0, 2)), backupLabels = labels(backups);
	const endMinute = Math.floor(Date.now() / 60_000) - 1;
	const recentMinutes = Array.from({ length: 10 }, (_, i) => {
		const iso = new Date((endMinute - 10 + i) * 60_000).toISOString();
		return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
	});
	const coverage = classifyCoverage(primaryLabels, backupLabels, today, gaps.settled, recentMinutes, gaps.unexplained);
	coverage.complete = [...lists.slice(0, 2), ...backups, heartbeats].every((l) => !l.truncated);
	gaps.recentMissing = coverage.recent.primary;
	const latestBackup = backups.flatMap((l) => l.objects).sort((a, b) => b.key.localeCompare(a.key))[0];
	const backupObject = latestBackup ? await r2.get(latestBackup.key) : null;
	const backupRecord = backupObject ? await backupObject.json<{ ts?: number; polled_at?: number }>() : null;
	const backup: FeedHealth['backup'] = {
		latestPoll: latestBackup ? { key: latestBackup.key, date: latestBackup.key.slice(-21, -11), time: latestBackup.key.slice(-10, -5).replace('-', ':'), uploadedAt: latestBackup.uploaded.toISOString() } : null,
		ts: typeof backupRecord?.ts === 'number' ? backupRecord.ts : null,
		polledAt: typeof backupRecord?.polled_at === 'number' ? backupRecord.polled_at : null,
	};
	const [coverageDays, summaries] = await Promise.all([
		Promise.all(dates.map(async (date) => {
			const obj = await r2.get(`health/feed-coverage/${date}.json`);
			return obj ? obj.json<FeedCoverageDay>() : null;
		})),
		Promise.all(dates.map(async (date) => {
			const obj = await r2.get(`health/feed-history/${date}.json`);
			return obj ? obj.json<FeedDaySummary>() : null;
		})),
	]);
	// Today's and yesterday's day docs are served fresh; the stored ones are
	// the record of past days. Today's is checkpointed hourly; yesterday's is
	// rewritten when it changes (after midnight, or for a late observation).
	if (coverage.complete) {
		// Finalize yesterday from both complete listings, including
		// observations that arrived after yesterday's last checkpoint.
		const fresh = [coverage.today, classifyCoverage(primaryLabels, backupLabels, dates[1], 1440, []).today];
		await Promise.all(fresh.map(async (day, i) => {
			const stored = coverageDays[i];
			const due = !stored || (i === 0 ? day.settled >= stored.settled + 60 : JSON.stringify(day) !== JSON.stringify(stored));
			if (due && r2.put) await r2.put(`health/feed-coverage/${day.date}.json`, JSON.stringify(day));
			coverageDays[i] = day;
		}));
	}
	const coverageHistory = coverageDays.filter((d): d is FeedCoverageDay => d !== null).reverse();
	// A day's summary only grows while its points are in the series: today's
	// is checkpointed hourly, and a finished day's written once it has all of
	// them (the tick after midnight), never shrunk as they age out.
	await Promise.all([0, 1].map(async (i) => {
		const day = summarizeFeedDay(dates[i], observed);
		const stored = summaries[i];
		if (!day.samples || (stored && stored.samples >= day.samples)) return;
		const due = !stored || i === 1 || day.samples >= stored.samples + 60;
		if (due && r2.put) await r2.put(`health/feed-history/${day.date}.json`, JSON.stringify(day));
		summaries[i] = day;
	}));
	const history = summaries.filter((s): s is FeedDaySummary => s !== null).reverse();
	return { feed: { latestPoll, drift, todayCount, todayExpected, last7Days: counts, gaps, history, coverage, backup, coverageHistory }, minutes };
}

const FEED_DRIFT_WINDOW_S = 24 * 3600;

/** Read the latest WAL record's `{ts, polled_at}` and fold the point into
 *  the last snapshot's rolling 24h series. Append is keyed on `polled_at`
 *  so re-computes (cron + on-demand snapshot refreshes) are idempotent.
 *  Overlapping refreshes can lose a sampled point, so these are sampled
 *  diagnostics; WAL records remain the complete source for audits.
 *  `observed` is the series before the 24h trim: the tick after midnight
 *  still has every point of the day that just ended. */
async function getFeedDrift(
	r2: HealthR2,
	latestKey: string | null,
	prevSeries: FeedObservation[],
): Promise<{ drift: FeedDrift | null; observed: FeedObservation[] }> {
	const obj = latestKey ? await r2.get(latestKey) : null;
	const rec = obj ? await obj.json<{ ts?: number; polled_at?: number; pop?: string }>() : null;
	if (typeof rec?.ts !== 'number' || typeof rec.polled_at !== 'number') return { drift: null, observed: prevSeries };
	const latestS = rec.polled_at - rec.ts;
	const observed = prevSeries.length && prevSeries[prevSeries.length - 1][0] >= rec.polled_at
		? prevSeries
		: [...prevSeries, [rec.polled_at, latestS, rec.pop ?? null] as FeedObservation];
	const cutoff = rec.polled_at - FEED_DRIFT_WINDOW_S;
	const series = observed.filter(([t]) => t >= cutoff);
	return { drift: { latestS, ts: rec.ts, polledAt: rec.polled_at, series, pop: rec.pop ?? null }, observed };
}

export async function getCompactionHealth(r2: HealthR2): Promise<CompactionHealth> {
	const [daily, { hourly }] = await Promise.all([getDailyCompactionHealth(r2), hourlyCompactionHealth(r2)]);
	return { daily, hourly };
}

async function getDailyCompactionHealth(r2: HealthR2): Promise<CompactionHealth['daily']> {
	// Daily: list `gbfs/status/` with delimiter so we only see top-level
	// objects (the `*.parquet` daily compactions) not the per-date dirs.
	// Cursor-follow required: the per-date dirs each contain 1440 minute
	// files, so the 1000-raw-key page cap kicks in after ~0.7 days.
	const dailyList = await listAllDelimited(r2, 'gbfs/status/', 100);
	const dailyParquets = dailyList.objects
		.filter((o) => /gbfs\/status\/\d{4}-\d{2}-\d{2}\.parquet$/.test(o.key))
		.map((o) => o.key.match(/(\d{4}-\d{2}-\d{2})\.parquet$/)![1])
		.sort();
	return {
		latestDate: dailyParquets.length > 0 ? dailyParquets[dailyParquets.length - 1] : null,
		count: dailyParquets.length,
	};
}

/** Hourly h1: today's, falling back to yesterday's for `latestKey` — the
 *  first h1 of a UTC day lands ~1h after 00:00Z, and a today-only lookup
 *  read as "last shard ever" until then. `base` extended by HEADs when it
 *  can be, else two LISTs. */
async function hourlyCompactionHealth(
	r2: HealthR2,
	base?: H1Hours,
): Promise<{ hourly: CompactionHealth['hourly']; h1: H1Hours }> {
	const now = Date.now();
	const extended = r2.head ? await extendH1({ head: r2.head.bind(r2) }, base, now) : null;
	if (extended) return { hourly: h1Health(extended, now), h1: extended };
	const days = [dateAtOffset(0), dateAtOffset(1)];
	const [h1Today, h1Yesterday] = await Promise.all(
		days.map((date) => r2.list({ prefix: `gbfs/avail/h1/${date}/`, limit: 30 })),
	);
	const h1 = h1FromListings([{ day: days[0], keys: h1Today.objects.map((o) => o.key) }, { day: days[1], keys: h1Yesterday.objects.map((o) => o.key) }], now);
	const h1Latest = (h1Today.objects.length > 0 ? h1Today : h1Yesterday).objects.map((o) => o.key).sort();
	return {
		hourly: { latestKey: h1Latest.length > 0 ? h1Latest[h1Latest.length - 1] : null, todayCount: h1Today.objects.length },
		h1,
	};
}

/** Cells deployed by the cascade worker. Mirrors `gbfs/lib/cascade.ts`'s
 *  `CONS_LEVELS_BY_AGG` + `AGG_LEVELS` to avoid a circular import. */
const DEPLOYED_CELLS: Array<{ agg: string; cons: string }> = [
	// agg-self (cons == agg)
	{ agg: '1m', cons: '1m' },
	{ agg: '5m', cons: '5m' },
	{ agg: '15m', cons: '15m' },
	{ agg: '1h', cons: '1h' },
	{ agg: '1d', cons: '1d' },
	// cons-only @ agg=1m
	{ agg: '1m', cons: '5m' },
	{ agg: '1m', cons: '15m' },
	{ agg: '1m', cons: '1h' },
	// cons-only @ agg=5m
	{ agg: '5m', cons: '15m' },
	{ agg: '5m', cons: '1h' },
	{ agg: '5m', cons: '3h' },
	{ agg: '5m', cons: '8h' },
	{ agg: '5m', cons: '1d' },
	// cons-only @ agg=15m
	{ agg: '15m', cons: '1h' },
	{ agg: '15m', cons: '3h' },
	{ agg: '15m', cons: '8h' },
	{ agg: '15m', cons: '1d' },
	{ agg: '15m', cons: '3d' },
	// cons-only @ agg=1h
	{ agg: '1h', cons: '3h' },
	{ agg: '1h', cons: '8h' },
	{ agg: '1h', cons: '1d' },
	{ agg: '1h', cons: '3d' },
	// cons-only @ agg=1d
	{ agg: '1d', cons: '3d' },
];

/** Per `gbfs/grid.yaml` but not yet deployed. Worth surfacing so the
 *  health page shows "specced × built" deltas. */
const SPECCED_BUT_NOT_DEPLOYED: Array<{ agg: string; cons: string }> = [
	// agg=1m bigger cons (gha-runner per spec)
	{ agg: '1m', cons: '3h' },
	{ agg: '1m', cons: '8h' },
	{ agg: '1m', cons: '1d' },
	// agg=5m wide cons
	{ agg: '5m', cons: '5d' },
	// agg=15m wider cons
	{ agg: '15m', cons: '10d' },
	// agg=1h wider cons
	{ agg: '1h', cons: '1w' },
	{ agg: '1h', cons: '1mo' },
	{ agg: '1h', cons: '2mo' },
	// agg=1d wider cons
	{ agg: '1d', cons: '1w' },
	{ agg: '1d', cons: '1mo' },
	{ agg: '1d', cons: '3mo' },
	{ agg: '1d', cons: '1y' },
	{ agg: '1d', cons: '3y' },
];

async function probeCell(
	r2: HealthR2,
	agg: string,
	cons: string,
): Promise<CascadeCell> {
	const prefix = `gbfs/avail/agg=${agg}/cons=${cons}/`;
	const { objects, truncated } = await listAll(r2, prefix, 3);
	const sorted = [...objects].sort((a, b) => a.uploaded.getTime() - b.uploaded.getTime());
	const latest = sorted.length > 0 ? sorted[sorted.length - 1] : null;
	return {
		agg,
		cons,
		shardCount: objects.length + (truncated ? 1 : 0), // approx-tag if capped
		latestKey: latest ? latest.key : null,
		latestUploadedAt: latest ? latest.uploaded.toISOString() : null,
	};
}

export async function getCascadeHealth(r2: HealthR2): Promise<CascadeHealth> {
	const cells = await Promise.all(DEPLOYED_CELLS.map((c) => probeCell(r2, c.agg, c.cons)));
	const expectedCells = [
		...DEPLOYED_CELLS.map((c) => ({ ...c, deployed: true })),
		...SPECCED_BUT_NOT_DEPLOYED.map((c) => ({ ...c, deployed: false })),
	];
	return { cells, expectedCells };
}

/** Python-side snake_case → camelCase mapping for the R2 JSON payload. */
interface RawTripdataSummary {
	generated_at: string;
	latest_zip: string | null;
	latest_month: string | null;
	recent_months: string[];
	total_zips: number;
}

/** Snapshot per-tier min-cover status for unified-shard-ladder pyramids.
 *  Reads `pyramid_shards` directly (all rows: `tier, shard_dur,
 *  period_start`), computes the expected min-cover for `[genesis, now)`
 *  from `avail_geo.ts`'s `TIERS`, and reports:
 *    - which cover slots are satisfied by present shards
 *    - the first missing period (if any)
 *    - `staleShardCount`: present shards NOT in the current min-cover
 *      (usually old max-rung tiles that got superseded — GC candidates)
 *
 *  D1 column compatibility: pre-P3 the column is `cadence`; post-P3 it's
 *  `shard_dur`. Probe schema once and substitute. */
export async function getPyramidsHealth(db: D1Database, r2?: HealthR2): Promise<PyramidsHealth> {
	// Probe which column name the D1 schema uses (P3 transition).
	let shardCol = 'shard_dur';
	try {
		const cols = await db.prepare("PRAGMA table_info(pyramid_shards)").all<{ name: string }>();
		const names = new Set((cols.results ?? []).map((r) => r.name));
		if (names.has('shard_dur')) shardCol = 'shard_dur';
		else if (names.has('cadence')) shardCol = 'cadence';
	} catch {
		// Fall through with default.
	}

	const { TIERS, AVAIL_GENESIS } = await import('./avail_geo');
	const { RIDES_TIERS, RIDES_GENESIS } = await import('./rides_v1');
	const out: PyramidsHealth = [];
	for (const { name, keyPrefix, rides } of healthPyramids()) {
		const cover = await pyramidCover(
			db, name, keyPrefix, shardCol,
			rides ? RIDES_TIERS : TIERS, rides ? RIDES_GENESIS : AVAIL_GENESIS,
		);
		if (!cover) continue;
		if (r2) await annotateSegmentBytes(r2, keyPrefix, cover);
		out.push(cover);
	}
	return out;
}

/** Attach R2 object sizes to present cover segments (tooltip fodder on
 *  the /health timeline bars): one paginated LIST per pyramid prefix,
 *  joined by key. Best-effort — a LIST failure leaves segments bare. */
async function annotateSegmentBytes(
	r2: HealthR2,
	keyPrefix: string,
	cover: PyramidCoverStatus,
): Promise<void> {
	try {
		const { objects } = await listAll(r2, `${keyPrefix}/`, 10);
		const sizes = new Map(objects.map((o) => [o.key, o.size]));
		for (const t of cover.tiers) {
			for (const s of t.segments) {
				if (s.key !== undefined) {
					const size = sizes.get(s.key);
					if (size !== undefined) (s as { bytes?: number }).bytes = size;
				}
			}
		}
	} catch {
		// Sizes are decoration; never fail the snapshot over them.
	}
}

/** Registry pyramids surfaced on /health: (D1 `pyramid` name, R2 key
 *  prefix). avail-v6 + smg-v1 share the TIERS ladder; rides pyramids
 *  carry their own ladder + genesis (`rides: true`). */
const healthPyramids = (): { name: string; keyPrefix: string; rides?: boolean }[] => [
	{ name: 'avail-v6', keyPrefix: 'avail-v6' },
	// Station-minute states: avail-v6's ladder + genesis (`configs/pyramids/smg-v1.yaml`).
	{ name: 'smg-v1', keyPrefix: 'smg-v1' },
	{ name: ridesPyramidName('start'), keyPrefix: 'rides/start', rides: true },
	{ name: ridesPyramidName('end'), keyPrefix: 'rides/end', rides: true },
];

/** Cover status for one registry pyramid — `pyrmts-cfw`'s
 *  `pyramidCover` with ctbk's key template + genesis threading. */
async function pyramidCover(
	db: D1Database,
	PYRAMID: string,
	keyPrefix: string,
	shardCol: string,
	TIERS: Tier[],
	AVAIL_GENESIS: Date,
): Promise<PyramidCoverStatus | null> {
	const pyramid = {
		tiers: TIERS,
		keyTemplate: `${keyPrefix}/{tier}/{shard}/{period}.parquet`,
	} as unknown as Pyramid;
	return cfwPyramidCover(db, pyramid, { name: PYRAMID, genesis: AVAIL_GENESIS, shardCol });
}

export async function getTripdataHealth(r2: HealthR2): Promise<TripdataHealth | null> {
	const obj = await r2.get('tripdata/latest.json');
	if (!obj) return null;
	const raw = await obj.json<RawTripdataSummary>();
	return {
		generatedAt: raw.generated_at ?? null,
		latestZip: raw.latest_zip ?? null,
		latestMonth: raw.latest_month ?? null,
		recentMonths: raw.recent_months ?? [],
		totalZips: raw.total_zips ?? 0,
	};
}

/** `pyrmts.Storage` view of a `HealthR2` binding — enough surface for
 *  `pyrmts-cfw`'s JSON-doc helpers (get/put/list; the byte payloads are
 *  all JSON, so the encode round-trip through `json()` is lossless).
 *  `head`/`getRange` are unused by those helpers. */
function healthR2Storage(r2: HealthR2): Storage {
	return {
		async get(key) {
			const obj = await r2.get(key);
			if (!obj) return null;
			return new TextEncoder().encode(JSON.stringify(await obj.json()));
		},
		async put(key, bytes) {
			if (r2.put) await r2.put(key, new TextDecoder().decode(bytes));
		},
		async *list(prefix) {
			let cursor: string | undefined;
			do {
				const page = await r2.list({ prefix, cursor, limit: 1000 });
				for (const o of page.objects) yield o.key;
				cursor = page.truncated ? page.cursor : undefined;
			} while (cursor);
		},
		head() { throw new Error('healthR2Storage: head unsupported'); },
		getRange() { throw new Error('healthR2Storage: getRange unsupported'); },
	};
}

/** Recent driver build-progress docs — `pyrmts-cfw`'s `getBuildsHealth`
 *  over the ctbk progress prefix. */
export async function getBuildsHealth(r2: HealthR2): Promise<BuildProgress[]> {
	return cfwGetBuildsHealth(healthR2Storage(r2), { prefix: 'gbfs/build-progress/' });
}

export const HEALTH_INVENTORY_KEY = 'health/inventory.json';

interface HealthInventory {
	generatedAt: number | null;
	feedCounts: FeedHealth['last7Days'];
	daily: CompactionHealth['daily'];
	cascade: CascadeHealth;
	pyramids: PyramidsHealth;
	builds: BuildProgress[];
	/** From this refresh's listings; merged into each minute's record. */
	carry?: HealthCarry;
}

/** Broad scans are only called by the hourly cron branch, never by HTTP
 *  cache misses or live health requests. A failed refresh leaves the last
 *  good inventory and its timestamp intact. */
export async function refreshHealthInventory(r2: HealthR2, db?: D1Database): Promise<HealthInventory> {
	const now = Date.now();
	const [today, yesterday] = [dateAtOffset(0), dateAtOffset(1)];
	const [statusLists, heartbeats, probes, h1Lists, daily, cascade, pyramids, builds] = await Promise.all([
		Promise.all(Array.from({ length: 7 }, (_, i) => listAll(r2, `gbfs/status/${dateAtOffset(6 - i)}/`, 3))),
		listAll(r2, `gbfs/heartbeat/${today}/`, 3),
		Promise.all([today, yesterday].map((date) => listAll(r2, `gbfs/probe/v11/${date}/`, 3))),
		Promise.all([today, yesterday].map((date) => r2.list({ prefix: `gbfs/avail/h1/${date}/`, limit: 30 }))),
		getDailyCompactionHealth(r2),
		getCascadeHealth(r2),
		db ? getPyramidsHealth(db, r2) : Promise.resolve<PyramidsHealth>([]),
		getBuildsHealth(r2),
	]);
	const feedCounts = statusLists.map(({ objects }, i) => ({
		date: dateAtOffset(6 - i), count: objects.length, expected: i === 6 ? minutesElapsedTodayUtc() : 1440,
	}));
	const carry: HealthCarry = {
		feed: feedMinutesFromListings({ status: [statusLists[6], statusLists[5]], heartbeat: [heartbeats], probe: probes }, Math.floor(now / 60_000) * 60_000),
		h1: h1FromListings([{ day: today, keys: h1Lists[0].objects.map((o) => o.key) }, { day: yesterday, keys: h1Lists[1].objects.map((o) => o.key) }], now),
	};
	const inventory = { generatedAt: Math.floor(now / 1000), feedCounts, daily, cascade, pyramids, builds, carry };
	if (r2.put) await r2.put(HEALTH_INVENTORY_KEY, JSON.stringify(inventory));
	return inventory;
}

async function readHealthInventory(r2: HealthR2): Promise<HealthInventory> {
	const obj = await r2.get(HEALTH_INVENTORY_KEY);
	if (obj) return obj.json<HealthInventory>();
	// Preserve the pre-deploy inventory until the first hourly cron. Carry
	// its original timestamp through successive minute snapshots.
	const oldObj = await r2.get(HEALTH_SNAPSHOT_KEY);
	const old = oldObj ? await oldObj.json<HealthSnapshot>() : null;
	return {
		generatedAt: old ? (old.inventoryGeneratedAt === undefined ? old.generatedAt : old.inventoryGeneratedAt) : null,
		feedCounts: old?.feed.last7Days ?? [],
		daily: old?.compactions.daily ?? { latestDate: null, count: 0 },
		cascade: old?.cascade ?? {
			cells: [],
			expectedCells: [
				...DEPLOYED_CELLS.map((c) => ({ ...c, deployed: true })),
				...SPECCED_BUT_NOT_DEPLOYED.map((c) => ({ ...c, deployed: false })),
			],
		},
		pyramids: old?.pyramids ?? [],
		builds: old?.builds ?? [],
	};
}

/** Use the trigger's scheduled time rather than delivery time (cron can
 *  arrive late). Public requests cannot opt into an inventory scan. */
export function shouldRefreshHealthInventory(scheduledTime: number): boolean {
	return new Date(scheduledTime).getUTCMinutes() === 0;
}

export async function getHealthSnapshot(
	r2: HealthR2,
	db?: D1Database,
): Promise<HealthSnapshot> {
	const [inventory, prev] = await Promise.all([readHealthInventory(r2), readPrevSnapshot(r2)]);
	const [{ feed, minutes }, { hourly, h1 }, tripdata, stations, alerts] = await Promise.all([
		feedHealth(r2, {
			cachedCounts: inventory.feedCounts,
			base: mergeFeedMinutes(prev?.carry?.feed, inventory.carry?.feed),
			prev: prev?.feed,
		}),
		hourlyCompactionHealth(r2, mergeH1(prev?.carry?.h1, inventory.carry?.h1)),
		getTripdataHealth(r2),
		db ? getStationsHealth(db) : Promise.resolve(null),
		getAlertsHeartbeat(r2),
	]);
	const pyramidTips = db ? await getPyramidTips(db) : undefined;
	const d1 = db ? { sizeBytes: await getD1SizeBytes(db) } : undefined;
	const { DEFAULT_PYRAMID } = await import('./avail_geo');
	return {
		generatedAt: Math.floor(Date.now() / 1000),
		inventoryGeneratedAt: inventory.generatedAt,
		feed,
		compactions: { daily: inventory.daily, hourly },
		cascade: inventory.cascade,
		pyramids: inventory.pyramids,
		defaultPyramid: DEFAULT_PYRAMID,
		tripdata,
		builds: inventory.builds,
		stations,
		alerts,
		pyramidTips,
		d1,
		carry: { feed: minutes, h1 },
	};
}

/** The last snapshot: the record of which feed minutes and h1 shards exist,
 *  and the drift series, that this one extends. */
async function readPrevSnapshot(r2: HealthR2): Promise<HealthSnapshot | null> {
	const obj = await r2.get(HEALTH_SNAPSHOT_KEY);
	return obj ? obj.json<HealthSnapshot>() : null;
}

export async function getD1SizeBytes(db: D1Database): Promise<number | null> {
	const r = await db.prepare('SELECT 1').run();
	return r.meta.size_after ?? null;
}

export async function getPyramidTips(db: D1Database): Promise<Record<string, number | null>> {
	const rows = await Promise.all(WATCHED_PYRAMIDS.map((p) =>
		db.prepare('SELECT MAX(period_end) AS t FROM pyramid_shards WHERE pyramid = ?').bind(watchedRegistryName(p)).first<{ t: number | null }>()));
	return Object.fromEntries(WATCHED_PYRAMIDS.map((p, i) => [p, rows[i]?.t ?? null]));
}

export async function getStationsHealth(db: D1Database): Promise<StationsHealth> {
	const row = await db.prepare('SELECT MAX(updated_at) AS t FROM stations WHERE in_gbfs = 1').first<{ t: number | null }>();
	return { lastUpdatedAt: row?.t ?? null };
}

async function getAlertsHeartbeat(r2: HealthR2): Promise<AlertsHeartbeat | null> {
	const obj = await r2.get(ALERTS_HEARTBEAT_KEY);
	return obj ? obj.json<AlertsHeartbeat>() : null;
}

/** Minutely alert inputs merged with the separately persisted hourly
 *  inventory. HTTP refreshes perform only the narrow live checks. */
export const HEALTH_SNAPSHOT_KEY = 'health/snapshot.json';

/** Serve-stale threshold: a snapshot older than this falls back to live
 *  compute (cron dead / first deploy). Comfortably above the 1-min cron
 *  cadence so a single missed tick doesn't blow the fast path. */
export const HEALTH_SNAPSHOT_MAX_AGE_S = 300;

/** Compute the snapshot and persist it to R2 (cron path) — `pyrmts-cfw`'s
 *  snapshot-cache pattern. */
export async function computeAndStoreHealthSnapshot(
	r2: HealthR2,
	db?: D1Database,
): Promise<HealthSnapshot> {
	return computeAndStoreSnapshot(
		healthR2Storage(r2), HEALTH_SNAPSHOT_KEY, () => getHealthSnapshot(r2, db));
}

/** Read the cron-refreshed snapshot if it's fresh; null → caller computes
 *  live (and should persist the result for the next request). */
export async function readCachedHealthSnapshot(
	r2: HealthR2,
): Promise<HealthSnapshot | null> {
	return readCachedSnapshot<HealthSnapshot>(
		healthR2Storage(r2), HEALTH_SNAPSHOT_KEY, HEALTH_SNAPSHOT_MAX_AGE_S);
}
