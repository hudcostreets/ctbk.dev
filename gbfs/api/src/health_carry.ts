/** What each health snapshot hands the next one, so a minute's checks HEAD
 *  only the few keys that are new instead of LISTing whole day prefixes.
 *  LIST is a Class A R2 operation ($4.50/M), HEAD Class B ($0.36/M); the
 *  feed's minute keys are known in advance (`<prefix><date>/<HH>-<MM><ext>`).
 *  The hourly inventory LISTs the same prefixes and its record is merged in,
 *  so anything a HEAD missed is corrected within the hour. */

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** A feed minute that isn't there yet is HEADed again for this long. Keys
 *  land within ~100s of their minute (2026-12-23: max 101s over 4,239), so
 *  only a missing minute (the primary misses ~80 a day) pays every HEAD. */
export const FEED_RECHECK_MS = 5 * MIN;
/** An hourly h1 shard is due this long after its hour ends (the compactor
 *  runs at :05), and HEADed until it appears or this window passes. */
export const H1_DUE_MS = 10 * MIN;
export const H1_RECHECK_MS = 3 * HOUR;

export type Feed = 'status' | 'heartbeat' | 'probe';
export const FEEDS: Record<Feed, { prefix: string; ext: string; days: 1 | 2 }> = {
	status: { prefix: 'gbfs/status/', ext: '.json', days: 2 },
	// `gbfs/worker`'s per-poll marker; only today's are checked.
	heartbeat: { prefix: 'gbfs/heartbeat/', ext: '.txt', days: 1 },
	// The backup feed (`gbfs/poller-v11`).
	probe: { prefix: 'gbfs/probe/v11/', ext: '.json', days: 2 },
};

export interface FeedMinutes {
	/** Minute boundary (epoch ms) before which every minute is settled:
	 *  listed, or HEADed until `FEED_RECHECK_MS` after it. */
	through: number;
	/** `<feed>/<YYYY-MM-DD>` → that UTC day's present minutes: a base64
	 *  bitmap, bit `h * 60 + m`. A missing entry means no minutes. */
	days: Record<string, string>;
	/** Each feed's newest key and its upload time (epoch ms). */
	latest: Partial<Record<Feed, { key: string; uploaded: number }>>;
	/** False if a listing behind this record was truncated. */
	complete: boolean;
}

export interface H1Hours {
	/** Every hour due before this (epoch ms) was listed or HEADed. */
	through: number;
	/** `<YYYY-MM-DD>` → bitmask of the hours whose h1 shard exists. */
	days: Record<string, number>;
}

export interface HealthCarry {
	feed: FeedMinutes;
	h1: H1Hours;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;

export function minuteKey(feed: Feed, t: number): string {
	const d = new Date(t);
	return `${FEEDS[feed].prefix}${utcDay(t)}/${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}${FEEDS[feed].ext}`;
}

/** Minute of day (0–1439) a feed key names, or null. */
export function keyMinute(key: string): { day: string; minute: number } | null {
	const m = key.match(/(\d{4}-\d{2}-\d{2})\/(\d{2})-(\d{2})\.\w+$/);
	return m ? { day: m[1], minute: Number(m[2]) * 60 + Number(m[3]) } : null;
}

export function encodeMinutes(minutes: Iterable<number>): string {
	const bytes = new Uint8Array(180);
	for (const m of minutes) bytes[m >> 3] |= 1 << (m & 7);
	return btoa(String.fromCharCode(...bytes));
}

export function decodeMinutes(b64: string | undefined): Set<number> {
	const out = new Set<number>();
	if (!b64) return out;
	const s = atob(b64);
	for (let i = 0; i < s.length; i++) {
		const byte = s.charCodeAt(i);
		for (let b = 0; b < 8; b++) if (byte & (1 << b)) out.add(i * 8 + b);
	}
	return out;
}

/** The days a record keeps at `now`: today and yesterday. */
function liveDays(now: number): string[] {
	return [utcDay(now), utcDay(now - DAY)];
}

/** Union of two records' minutes, newest of their `latest`s. Complete if
 *  either is: a truncated listing only lacks keys, which the other has. */
export function mergeFeedMinutes(a: FeedMinutes | undefined, b: FeedMinutes | undefined): FeedMinutes | undefined {
	if (!a || !b) return a ?? b;
	const days: Record<string, string> = {};
	for (const k of new Set([...Object.keys(a.days), ...Object.keys(b.days)])) {
		days[k] = encodeMinutes([...decodeMinutes(a.days[k]), ...decodeMinutes(b.days[k])]);
	}
	const latest: FeedMinutes['latest'] = {};
	for (const f of Object.keys(FEEDS) as Feed[]) {
		const x = a.latest[f], y = b.latest[f];
		latest[f] = !x ? y : !y ? x : (y.key > x.key ? y : x);
	}
	return { through: Math.max(a.through, b.through), days, latest, complete: a.complete || b.complete };
}

export function mergeH1(a: H1Hours | undefined, b: H1Hours | undefined): H1Hours | undefined {
	if (!a || !b) return a ?? b;
	const days: Record<string, number> = {};
	for (const k of new Set([...Object.keys(a.days), ...Object.keys(b.days)])) days[k] = (a.days[k] ?? 0) | (b.days[k] ?? 0);
	return { through: Math.max(a.through, b.through), days };
}

/** A record from complete listings of today's and yesterday's prefixes. */
export function feedMinutesFromListings(
	listings: Partial<Record<Feed, Array<{ objects: Array<{ key: string; uploaded: Date }>; truncated: boolean }>>>,
	through: number,
): FeedMinutes {
	const sets: Record<string, Set<number>> = {};
	const latest: FeedMinutes['latest'] = {};
	let complete = true;
	for (const [feed, lists] of Object.entries(listings) as Array<[Feed, NonNullable<(typeof listings)[Feed]>]>) {
		for (const { objects, truncated } of lists) {
			complete &&= !truncated;
			for (const o of objects) {
				const km = keyMinute(o.key);
				if (!km) continue;
				(sets[`${feed}/${km.day}`] ??= new Set()).add(km.minute);
				if (!latest[feed] || o.key > latest[feed]!.key) latest[feed] = { key: o.key, uploaded: o.uploaded.getTime() };
			}
		}
	}
	return { through, days: Object.fromEntries(Object.entries(sets).map(([k, s]) => [k, encodeMinutes(s)])), latest, complete };
}

export interface CarryR2 {
	head(key: string): Promise<{ uploaded: Date } | null>;
}

/** Bring `base` up to the minute before `now`: HEAD each feed minute from
 *  the last `FEED_RECHECK_MS` that `base` hasn't seen. Null if `base` can't
 *  be extended (missing, or a gap since it longer than the recheck window,
 *  whose minutes no one checked): the caller lists instead. */
export async function extendFeedMinutes(r2: CarryR2, base: FeedMinutes | undefined, now: number): Promise<FeedMinutes | null> {
	const through = Math.floor(now / MIN) * MIN;
	if (!base || base.through < through - FEED_RECHECK_MS) return null;
	const days = liveDays(now);
	const sets: Record<string, Set<number>> = {};
	for (const f of Object.keys(FEEDS) as Feed[]) for (const d of days) sets[`${f}/${d}`] = decodeMinutes(base.days[`${f}/${d}`]);
	const latest = { ...base.latest };
	const checks: Array<Promise<void>> = [];
	for (let t = through - FEED_RECHECK_MS; t < through; t += MIN) {
		for (const [f, { days: n }] of Object.entries(FEEDS) as Array<[Feed, (typeof FEEDS)[Feed]]>) {
			if (dayStart(t) < dayStart(now) - (n - 1) * DAY) continue;
			const set = sets[`${f}/${utcDay(t)}`];
			const minute = Math.floor((t - dayStart(t)) / MIN);
			if (set.has(minute)) continue;
			const key = minuteKey(f, t);
			checks.push(r2.head(key).then((h) => {
				if (!h) return;
				set.add(minute);
				if (!latest[f] || key > latest[f]!.key) latest[f] = { key, uploaded: h.uploaded.getTime() };
			}));
		}
	}
	await Promise.all(checks);
	return {
		through,
		days: Object.fromEntries(Object.entries(sets).filter(([, s]) => s.size > 0).map(([k, s]) => [k, encodeMinutes(s)])),
		latest,
		complete: base.complete,
	};
}

/** A feed's minutes on `day` as the `{ key, uploaded }` objects a LIST
 *  would return. Only the newest key's `uploaded` is real (the only one
 *  the health checks read); the rest get the minute's own time. */
export function feedObjects(m: FeedMinutes, feed: Feed, day: string): Array<{ key: string; uploaded: Date }> {
	const start = Date.parse(`${day}T00:00:00Z`);
	return [...decodeMinutes(m.days[`${feed}/${day}`])].sort((a, b) => a - b).map((minute) => {
		const key = minuteKey(feed, start + minute * MIN);
		const l = m.latest[feed];
		return { key, uploaded: new Date(l?.key === key ? l.uploaded : start + minute * MIN) };
	});
}

export const h1Key = (day: string, hour: number) => `gbfs/avail/h1/${day}/${pad(hour)}.parquet`;

export function h1FromListings(days: Array<{ day: string; keys: string[] }>, through: number): H1Hours {
	const out: Record<string, number> = {};
	for (const { day, keys } of days) {
		for (const k of keys) {
			const m = k.match(/\/(\d{2})\.parquet$/);
			if (m) out[day] = (out[day] ?? 0) | (1 << Number(m[1]));
		}
	}
	return { through, days: out };
}

/** Bring `base` up to `now`: HEAD each hour shard of today and yesterday
 *  that's due and missing, for `H1_RECHECK_MS` after it's due. Null if
 *  `base` can't be extended (as `extendFeedMinutes`). */
export async function extendH1(r2: CarryR2, base: H1Hours | undefined, now: number): Promise<H1Hours | null> {
	if (!base || base.through < now - H1_RECHECK_MS) return null;
	const days: Record<string, number> = {};
	for (const d of liveDays(now)) if (base.days[d]) days[d] = base.days[d];
	const checks: Array<Promise<void>> = [];
	for (let h = Math.floor((now - H1_DUE_MS - H1_RECHECK_MS) / HOUR) * HOUR; h + HOUR + H1_DUE_MS <= now; h += HOUR) {
		const day = utcDay(h), hour = new Date(h).getUTCHours();
		if (h + HOUR + H1_DUE_MS <= now - H1_RECHECK_MS || dayStart(h) < dayStart(now) - DAY || ((days[day] ?? 0) & (1 << hour))) continue;
		checks.push(r2.head(h1Key(day, hour)).then((found) => { if (found) days[day] = (days[day] ?? 0) | (1 << hour); }));
	}
	await Promise.all(checks);
	return { through: now, days };
}

/** `getHourlyCompactionHealth`'s result from a record. */
export function h1Health(h: H1Hours, now: number): { latestKey: string | null; todayCount: number } {
	const today = utcDay(now), yesterday = utcDay(now - DAY);
	const hours = (mask: number) => Array.from({ length: 24 }, (_, i) => i).filter((i) => mask & (1 << i));
	const todays = hours(h.days[today] ?? 0), yesterdays = hours(h.days[yesterday] ?? 0);
	const latestKey = todays.length ? h1Key(today, todays.at(-1)!) : yesterdays.length ? h1Key(yesterday, yesterdays.at(-1)!) : null;
	return { latestKey, todayCount: todays.length };
}
