/** R2 operations and D1 rows read by one `scheduled` tick, at minute 0 (the
 *  hourly inventory runs too) and at another minute. Both R2 classes are
 *  billed per call: LIST and PUT are Class A ($4.50/M past 1M a month), GET
 *  and HEAD Class B ($0.36/M past 10M). D1 bills rows read past an allowance
 *  every database on the account shares. Each tick runs against a counting
 *  R2 fake and a real local D1 (Miniflare's, which reports `rows_read` the
 *  way Cloudflare's does), seeded like prod on 2026-12-24 but smaller, and
 *  after a warm-up tick one minute earlier, so the state documents the tick
 *  maintains already exist, as they would in prod. */
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { listExpectedShards, type Pyramid } from 'pyrmts';
import { D1ShardIndex } from 'pyrmts-cfw';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TIERS, AVAIL_GENESIS } from './avail_geo';
import { V5_TIERS, RIDES_GENESIS } from './rides_v1';
import { getHealthSnapshot, HEALTH_SNAPSHOT_KEY, type HealthSnapshot } from './health';
import worker from './index';

const MIN = 60_000;
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Op = 'list' | 'get' | 'head' | 'put' | 'delete';
interface Obj { body: string; uploaded: Date; etag: string }

/** In-memory R2 that records every call: sorted keys, 1000-key pages with an
 *  opaque cursor, `delimiter`, `startAfter` and `onlyIf` preconditions. */
class CountingR2 {
	objects = new Map<string, Obj>();
	ops: Array<{ op: Op; key: string; hit: boolean }> = [];
	private n = 0;

	seed(key: string, body: string, uploaded: Date) {
		this.objects.set(key, { body, uploaded, etag: `s${++this.n}` });
	}

	private meta(key: string, o: Obj) {
		return { key, size: o.body.length, etag: o.etag, httpEtag: `"${o.etag}"`, uploaded: o.uploaded, customMetadata: {}, httpMetadata: {} };
	}

	async list(opts: { prefix?: string; cursor?: string; limit?: number; delimiter?: string; startAfter?: string } = {}) {
		const prefix = opts.prefix ?? '';
		this.ops.push({ op: 'list', key: prefix, hit: true });
		const limit = Math.min(opts.limit ?? 1000, 1000);
		let keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
		if (opts.startAfter) keys = keys.filter((k) => k > opts.startAfter!);
		const prefixes = new Set<string>();
		if (opts.delimiter) {
			keys = keys.filter((k) => {
				const i = k.indexOf(opts.delimiter!, prefix.length);
				if (i < 0) return true;
				prefixes.add(k.slice(0, i + 1));
				return false;
			});
		}
		const start = opts.cursor ? Number(opts.cursor) : 0;
		const page = keys.slice(start, start + limit);
		const truncated = start + limit < keys.length;
		return {
			objects: page.map((k) => this.meta(k, this.objects.get(k)!)),
			truncated,
			cursor: truncated ? String(start + limit) : undefined,
			delimitedPrefixes: [...prefixes].sort(),
		};
	}

	async head(key: string) {
		const o = this.objects.get(key);
		this.ops.push({ op: 'head', key, hit: !!o });
		return o ? this.meta(key, o) : null;
	}

	async get(key: string) {
		const o = this.objects.get(key);
		this.ops.push({ op: 'get', key, hit: !!o });
		if (!o) return null;
		return {
			...this.meta(key, o),
			json: async <T>() => JSON.parse(o.body) as T,
			text: async () => o.body,
			arrayBuffer: async () => new TextEncoder().encode(o.body).buffer,
		};
	}

	async put(key: string, value: string | ArrayBuffer | Uint8Array, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
		const cur = this.objects.get(key);
		const ok = !(opts?.onlyIf?.etagDoesNotMatch === '*' && cur)
			&& !(opts?.onlyIf?.etagMatches !== undefined && cur?.etag !== opts.onlyIf.etagMatches);
		this.ops.push({ op: 'put', key, hit: ok });
		if (!ok) return null;
		const body = typeof value === 'string' ? value : new TextDecoder().decode(value);
		const o = { body, uploaded: new Date(), etag: `e${++this.n}` };
		this.objects.set(key, o);
		return this.meta(key, o);
	}

	async delete(key: string) {
		this.ops.push({ op: 'delete', key, hit: this.objects.delete(key) });
	}
}

/** A key's shape, so counts group by what a call is for, not which minute. */
function shape(key: string): string {
	return key
		.replace(/^(avail-v6|smg-v1|rides\/(start|end))\/[^/]+\/[^/]+\/[^/]+\.parquet$/, '$1/<tier>/<shard>/<period>.parquet')
		.replace(/\d{4}-\d{2}-\d{2}/g, '<date>')
		.replace(/\/\d{2}-\d{2}\.(json|txt)$/, '/<hh-mm>.$1')
		.replace(/\/\d{2}\.parquet$/, '/<hh>.parquet');
}

/** `{ "<op> <key shape>[ (miss)]": count }`, sorted. */
function summarize(ops: CountingR2['ops']): Record<string, number> {
	const out: Record<string, number> = {};
	for (const { op, key, hit } of ops) {
		const k = `${op} ${shape(key)}${hit ? '' : ' (miss)'}`;
		out[k] = (out[k] ?? 0) + 1;
	}
	return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function totals(ops: CountingR2['ops']): Record<Op, number> {
	const out: Record<Op, number> = { list: 0, get: 0, head: 0, put: 0, delete: 0 };
	for (const { op } of ops) out[op]++;
	return out;
}

interface D1Call { sql: string; rowsRead: number }

/** Wrap a D1 binding to record each statement's `meta.rows_read`. `first()`
 *  runs as `all()`, which reads the same rows and also reports them. */
function countingD1(db: D1Database): { db: D1Database; calls: D1Call[] } {
	const calls: D1Call[] = [];
	const norm = (sql: string) => sql.replace(/\s+/g, ' ').trim();
	const wrap = (sql: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
		bind: (...args: unknown[]) => wrap(sql, stmt.bind(...args)),
		async all() {
			const r = await stmt.all();
			calls.push({ sql: norm(sql), rowsRead: r.meta.rows_read });
			return r;
		},
		async first(col?: string) {
			const r = await stmt.all<Record<string, unknown>>();
			calls.push({ sql: norm(sql), rowsRead: r.meta.rows_read });
			const row = r.results[0];
			return (row === undefined ? null : col === undefined ? row : row[col]) as never;
		},
		async run() {
			const r = await stmt.run();
			calls.push({ sql: norm(sql), rowsRead: r.meta.rows_read });
			return r;
		},
		raw: (...a: never[]) => (stmt.raw as (...x: never[]) => never)(...a),
		__inner: stmt,
	} as unknown as D1PreparedStatement);
	const counted = {
		prepare: (sql: string) => wrap(sql, db.prepare(sql)),
		async batch(stmts: D1PreparedStatement[]) {
			const rs = await db.batch(stmts.map((s) => (s as unknown as { __inner: D1PreparedStatement }).__inner));
			for (const r of rs) calls.push({ sql: '<batch>', rowsRead: r.meta.rows_read });
			return rs;
		},
		exec: (sql: string) => db.exec(sql),
		dump: () => db.dump(),
		withSession: () => { throw new Error('unused'); },
	} as unknown as D1Database;
	return { db: counted, calls };
}

/** Rows read per statement shape, summed. */
function rowsBySql(calls: D1Call[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const { sql, rowsRead } of calls) out[sql] = (out[sql] ?? 0) + rowsRead;
	return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// ─── Seed ────────────────────────────────────────────────────────────────────

/** Last data month of the rides pyramids (tripdata lags a month or more). */
const RIDES_DATA_END = Date.parse('2026-12-01T00:00:00Z');
/** Registered rows outside any pyramid's expected cover (superseded sub-rung
 *  tiles awaiting GC). Prod `avail-v6` had 87k on 2026-12-24. */
const AVAIL_EXTRA_ROWS = 20_000;

type Expected = ReturnType<typeof listExpectedShards>[number];

function expectedCover(prefix: string, rides: boolean, now: number): Expected[] {
	const pyr = { tiers: rides ? V5_TIERS : TIERS, keyTemplate: `${prefix}{tier}/{shard}/{period}.parquet` } as unknown as Pyramid;
	return listExpectedShards(pyr, { from: rides ? RIDES_GENESIS : AVAIL_GENESIS, to: new Date(now) });
}

/** Which expected shards exist (on R2 and in the registry), as in prod:
 *  `avail-v6`'s cascade writes each tile within a couple of minutes of its
 *  period ending; `smg-v1`'s daily Batch fill hasn't covered today yet; the
 *  rides pyramids stop at the last tripdata month. */
const PYRAMIDS: Array<{ name: string; prefix: string; rides: boolean; present: (e: Expected, now: number) => boolean }> = [
	{ name: 'avail-v6', prefix: 'avail-v6/', rides: false, present: (e, now) => e.periodEnd.getTime() <= now - 2 * MIN },
	{ name: 'smg-v1', prefix: 'smg-v1/', rides: false, present: (e, now) => e.periodStart.getTime() < Math.floor(now / DAY) * DAY },
	{ name: 'rides-start', prefix: 'rides/start/', rides: true, present: (e) => e.periodEnd.getTime() <= RIDES_DATA_END },
	{ name: 'rides-end', prefix: 'rides/end/', rides: true, present: (e) => e.periodEnd.getTime() <= RIDES_DATA_END },
];

/** One minute's feed objects: the WAL record, the backup feed's probe and
 *  (today only, as `gbfs/worker` writes them) the poll heartbeat. */
function seedFeedMinute(r2: CountingR2, t: number) {
	const record = JSON.stringify({ ts: t / 1000 - 20, polled_at: t / 1000 + 5, stations: [] });
	const name = `${isoDate(t)}/${pad(new Date(t).getUTCHours())}-${pad(new Date(t).getUTCMinutes())}`;
	r2.seed(`gbfs/status/${name}.json`, record, new Date(t + 5000));
	r2.seed(`gbfs/probe/v11/${name}.json`, record, new Date(t + 9000));
	r2.seed(`gbfs/heartbeat/${name}.txt`, 'ok\n', new Date(t + 5000));
}

/** Prod-shaped objects for a tick at `now`, with the feed through `now` − 2
 *  minutes: `measure` adds the last minute after its warm-up ticks, as the
 *  poller does each minute. */
function seedR2(r2: CountingR2, now: number) {
	const today = Math.floor(now / DAY) * DAY;
	for (let m = (today - 6 * DAY) / MIN; m < Math.floor(now / MIN) - 1; m++) seedFeedMinute(r2, m * MIN);
	for (const key of [...r2.objects.keys()]) {
		if (key.startsWith('gbfs/heartbeat/') && key < `gbfs/heartbeat/${isoDate(today)}/`) r2.objects.delete(key);
	}
	// Daily compactions through yesterday; hourly h1 shards through the last
	// complete hour.
	for (let d = today - 6 * DAY; d < today; d += DAY) r2.seed(`gbfs/status/${isoDate(d)}.parquet`, 'pq', new Date(d + DAY + 900_000));
	for (let h = today - DAY; h + 3_600_000 <= now - 10 * MIN; h += 3_600_000) {
		r2.seed(`gbfs/avail/h1/${isoDate(h)}/${pad(new Date(h).getUTCHours())}.parquet`, 'pq', new Date(h + 3_900_000));
	}
	r2.seed('tripdata/latest.json', JSON.stringify({ generated_at: '2026-12-24T09:00:00Z', latest_zip: '202511-citibike-tripdata.zip', latest_month: '202511', recent_months: ['202511'], total_zips: 150 }), new Date(today));
	for (const { prefix, rides, present } of PYRAMIDS) {
		for (const e of expectedCover(prefix, rides, now)) {
			if (present(e, now)) r2.seed(e.key, 'pq', e.periodEnd);
		}
	}
}

async function seedD1(db: D1Database, now: number) {
	for (const sql of D1ShardIndex.schemaSql()) await db.exec(sql.replace(/\s+/g, ' '));
	const schema = readFileSync(new URL('../../d1/schema.sql', import.meta.url), 'utf8')
		.replace(/--[^\n]*/g, '').split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
	for (const sql of schema) await db.exec(sql);
	const ins = db.prepare('INSERT INTO pyramid_shards (pyramid, tier, shard_dur, period_start, period_end, key, written_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
	const rows: D1PreparedStatement[] = [];
	for (const { name, prefix, rides, present } of PYRAMIDS) {
		for (const e of expectedCover(prefix, rides, now)) {
			if (present(e, now)) rows.push(ins.bind(name, e.tier, String(e.shardDur), e.periodStart.getTime(), e.periodEnd.getTime(), e.key, e.periodEnd.getTime()));
		}
	}
	for (let i = 0; i < rows.length; i += 100) await db.batch(rows.slice(i, i + 100));
	await db.prepare(
		`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${AVAIL_EXTRA_ROWS - 1}) `
		+ "INSERT INTO pyramid_shards SELECT 'avail-v6', '1m', 'sub', i * 60000, i * 60000 + 60000, 'avail-v6/1m/sub/' || i || '.parquet', 0 FROM n",
	).run();
	await db.prepare(
		'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2799) '
		+ `INSERT INTO stations (short_name, gbfs_station_id, name, in_gbfs, updated_at) SELECT 'S' || i, 'g' || i, 'Station ' || i, 1, ${Math.floor(now / 1000) - 600} FROM n`,
	).run();
	// No `ANALYZE`: prod's D1 has no `sqlite_stat1`, and statistics change
	// how SQLite plans the reconcile's slot lookup.
}

// ─── Tick ────────────────────────────────────────────────────────────────────

let mf: Miniflare;
beforeAll(async () => {
	mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("") } }', d1Databases: { DB: 'cron-ops' } });
	await mf.ready;
});
afterAll(async () => { await mf.dispose(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const realFetch = globalThis.fetch;

async function tickAt(r2: CountingR2, db: D1Database, at: number): Promise<void> {
	vi.setSystemTime(new Date(at));
	const waits: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {} };
	const env = { R2: r2, DB: db, SLACK_BOT_TOKEN: 'xoxb-test' };
	await worker.scheduled({ scheduledTime: at, cron: '* * * * *', noRetry() {} } as never, env as never, ctx as never);
	await Promise.all(waits);
}

/** Seed prod-shaped state for `at`, run a warm-up tick a minute earlier,
 *  then measure the tick at `at`. */
interface MeasureOpts {
	/** Edit the seeded objects before the warm-up ticks. */
	afterSeed?: (r2: CountingR2) => void;
	/** Edit state between the warm-up ticks and the measured one. */
	beforeTick?: (r2: CountingR2, db: D1Database) => Promise<void>;
}

async function measure(at: number, { afterSeed, beforeTick }: MeasureOpts = {}) {
	vi.useFakeTimers({ toFake: ['Date'] });
	const slack: string[] = [];
	vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith('https://slack.com/')) return realFetch(input, init);
		slack.push(url.replace('https://slack.com/api/', ''));
		return Promise.resolve(Response.json({ ok: true, ts: '1.0', channel: 'C1' }));
	});
	const errors: unknown[][] = [];
	vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a); });
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});

	const raw = await mf.getD1Database('DB');
	for (const { name } of (await raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results) {
		await raw.exec(`DROP TABLE "${name}"`);
	}
	await seedD1(raw, at);
	const r2 = new CountingR2();
	seedR2(r2, at);
	afterSeed?.(r2);
	const { db, calls } = countingD1(raw);

	// The previous hourly inventory, then the minutes before `at`: alerts
	// read the snapshot the previous tick wrote, so they settle (the first
	// ticks fire and resolve alerts) over consecutive minutes.
	await tickAt(r2, db, Math.floor((at - 1) / 3_600_000) * 3_600_000);
	for (const back of [3, 2, 1]) await tickAt(r2, db, at - back * MIN);
	seedFeedMinute(r2, at - MIN);
	await beforeTick?.(r2, raw);
	r2.ops.length = 0;
	calls.length = 0;
	slack.length = 0;
	await tickAt(r2, db, at);
	return { r2: r2.ops, d1: calls, slack, errors, db: raw, bucket: r2 };
}

describe('scheduled tick: R2 operations and D1 rows read', () => {
	it('at a minute other than 0', async () => {
		const { r2, d1, slack, errors } = await measure(Date.parse('2026-12-24T16:23:00Z'));
		expect(errors).toEqual([]);
		expect(slack).toEqual([]);
		expect.soft(totals(r2)).toMatchInlineSnapshot(`
			{
			  "delete": 0,
			  "get": 22,
			  "head": 3,
			  "list": 0,
			  "put": 1,
			}
		`);
		expect.soft(summarize(r2)).toMatchInlineSnapshot(`
			{
			  "get gbfs/alerts/heartbeat.json": 1,
			  "get gbfs/alerts/state.json": 1,
			  "get gbfs/probe/v11/<date>/<hh-mm>.json": 1,
			  "get gbfs/status/<date>/<hh-mm>.json": 1,
			  "get health/feed-coverage/<date>.json": 2,
			  "get health/feed-coverage/<date>.json (miss)": 5,
			  "get health/feed-history/<date>.json": 1,
			  "get health/feed-history/<date>.json (miss)": 6,
			  "get health/inventory.json": 1,
			  "get health/snapshot.json": 2,
			  "get tripdata/latest.json": 1,
			  "head gbfs/heartbeat/<date>/<hh-mm>.txt": 1,
			  "head gbfs/probe/v11/<date>/<hh-mm>.json": 1,
			  "head gbfs/status/<date>/<hh-mm>.json": 1,
			  "put health/snapshot.json": 1,
			}
		`);
		expect.soft(rowsBySql(d1)).toMatchInlineSnapshot(`
			{
			  "SELECT 1": 0,
			  "SELECT MAX(period_end) AS t FROM pyramid_shards WHERE pyramid = ?": 4,
			  "SELECT MAX(updated_at) AS t FROM stations WHERE in_gbfs = 1": 2800,
			  "SELECT s.tier, s.shard_dur, s.period_start FROM json_each(?) j CROSS JOIN pyramid_shards s ON s.pyramid = ? AND s.tier = j.value ->> 0 AND s.shard_dur = j.value ->> 1 AND s.period_start = j.value ->> 2": 26,
			}
		`);
	}, 120_000);

	it('at minute 0 (with the hourly inventory)', async () => {
		const { r2, d1, slack, errors } = await measure(Date.parse('2026-12-24T16:00:00Z'));
		expect(errors).toEqual([]);
		expect(slack).toEqual([]);
		expect.soft(totals(r2)).toMatchInlineSnapshot(`
			{
			  "delete": 0,
			  "get": 22,
			  "head": 55,
			  "list": 48,
			  "put": 3,
			}
		`);
		expect.soft(summarize(r2)).toMatchInlineSnapshot(`
			{
			  "get gbfs/alerts/heartbeat.json": 1,
			  "get gbfs/alerts/state.json": 1,
			  "get gbfs/probe/v11/<date>/<hh-mm>.json": 1,
			  "get gbfs/status/<date>/<hh-mm>.json": 1,
			  "get health/feed-coverage/<date>.json": 2,
			  "get health/feed-coverage/<date>.json (miss)": 5,
			  "get health/feed-history/<date>.json": 1,
			  "get health/feed-history/<date>.json (miss)": 6,
			  "get health/inventory.json": 1,
			  "get health/snapshot.json": 2,
			  "get tripdata/latest.json": 1,
			  "head avail-v6/<tier>/<shard>/<period>.parquet (miss)": 7,
			  "head gbfs/heartbeat/<date>/<hh-mm>.txt": 1,
			  "head gbfs/probe/v11/<date>/<hh-mm>.json": 1,
			  "head gbfs/status/<date>/<hh-mm>.json": 1,
			  "head rides/end/<tier>/<shard>/<period>.parquet (miss)": 10,
			  "head rides/start/<tier>/<shard>/<period>.parquet (miss)": 10,
			  "head smg-v1/<tier>/<shard>/<period>.parquet (miss)": 25,
			  "list avail-v6/": 1,
			  "list gbfs/avail/agg=15m/cons=15m/": 1,
			  "list gbfs/avail/agg=15m/cons=1d/": 1,
			  "list gbfs/avail/agg=15m/cons=1h/": 1,
			  "list gbfs/avail/agg=15m/cons=3d/": 1,
			  "list gbfs/avail/agg=15m/cons=3h/": 1,
			  "list gbfs/avail/agg=15m/cons=8h/": 1,
			  "list gbfs/avail/agg=1d/cons=1d/": 1,
			  "list gbfs/avail/agg=1d/cons=3d/": 1,
			  "list gbfs/avail/agg=1h/cons=1d/": 1,
			  "list gbfs/avail/agg=1h/cons=1h/": 1,
			  "list gbfs/avail/agg=1h/cons=3d/": 1,
			  "list gbfs/avail/agg=1h/cons=3h/": 1,
			  "list gbfs/avail/agg=1h/cons=8h/": 1,
			  "list gbfs/avail/agg=1m/cons=15m/": 1,
			  "list gbfs/avail/agg=1m/cons=1h/": 1,
			  "list gbfs/avail/agg=1m/cons=1m/": 1,
			  "list gbfs/avail/agg=1m/cons=5m/": 1,
			  "list gbfs/avail/agg=5m/cons=15m/": 1,
			  "list gbfs/avail/agg=5m/cons=1d/": 1,
			  "list gbfs/avail/agg=5m/cons=1h/": 1,
			  "list gbfs/avail/agg=5m/cons=3h/": 1,
			  "list gbfs/avail/agg=5m/cons=5m/": 1,
			  "list gbfs/avail/agg=5m/cons=8h/": 1,
			  "list gbfs/avail/h1/<date>/": 2,
			  "list gbfs/build-progress/": 1,
			  "list gbfs/heartbeat/<date>/": 1,
			  "list gbfs/probe/v11/<date>/": 3,
			  "list gbfs/status/": 1,
			  "list gbfs/status/<date>/": 13,
			  "list rides/end/": 1,
			  "list rides/start/": 1,
			  "list smg-v1/": 1,
			  "put health/feed-coverage/<date>.json": 1,
			  "put health/inventory.json": 1,
			  "put health/snapshot.json": 1,
			}
		`);
		expect.soft(rowsBySql(d1)).toMatchInlineSnapshot(`
			{
			  "PRAGMA table_info(pyramid_shards)": 0,
			  "SELECT 1": 0,
			  "SELECT MAX(period_end) AS t FROM pyramid_shards WHERE pyramid = ?": 4,
			  "SELECT MAX(updated_at) AS t FROM stations WHERE in_gbfs = 1": 2800,
			  "SELECT s.tier, s.shard_dur, s.period_start FROM json_each(?) j CROSS JOIN pyramid_shards s ON s.pyramid = ? AND s.tier = j.value ->> 0 AND s.shard_dur = j.value ->> 1 AND s.period_start = j.value ->> 2": 2520,
			  "SELECT tier, shard_dur AS sd, period_start FROM pyramid_shards WHERE pyramid = ?": 21237,
			}
		`);
	}, 120_000);
});

describe('registry reconcile', () => {
	/** Tiles on R2 whose registry rows went missing (write-then-die): an
	 *  avail-v6 tile that ended 20 min before the tick, one that ended 3
	 *  days before, and a smg-v1 tile from the day before. */
	function stranded(at: number): Expected[] {
		const avail = expectedCover('avail-v6/', false, at);
		const last = (es: Expected[], f: (e: Expected) => boolean) => es.filter(f)
			.sort((a, b) => a.periodEnd.getTime() - b.periodEnd.getTime() || a.key.localeCompare(b.key)).at(-1)!;
		return [
			last(avail, (e) => e.periodEnd.getTime() <= at - 20 * MIN),
			last(avail, (e) => e.periodEnd.getTime() <= at - 3 * DAY),
			last(expectedCover('smg-v1/', false, at), (e) => e.periodEnd.getTime() <= Math.floor(at / DAY) * DAY),
		];
	}

	/** The stranded tiles' keys, and which of them are registered after the tick. */
	async function registeredAfterTick(at: number, tiles = stranded(at)): Promise<{ stranded: string[]; registered: string[] }> {
		const { db, errors } = await measure(at, {
			beforeTick: async (_, raw) => {
				for (const e of tiles) await raw.prepare('DELETE FROM pyramid_shards WHERE key = ?').bind(e.key).run();
			},
		});
		expect(errors).toEqual([]);
		const rows = await db.prepare(`SELECT key FROM pyramid_shards WHERE key IN (${tiles.map(() => '?').join(', ')}) ORDER BY key`)
			.bind(...tiles.map((e) => e.key)).all<{ key: string }>();
		return { stranded: tiles.map((e) => e.key), registered: rows.results.map((r) => r.key) };
	}

	it('re-registers the avail-v6 tip each minute', async () => {
		expect(await registeredAfterTick(Date.parse('2026-12-24T16:23:00Z'))).toEqual({
			stranded: [
				'avail-v6/5m/1h/2026-12-24T15.parquet',
				'avail-v6/6h/8d/2026-12-13.parquet',
				'smg-v1/6h/1d/2026-12-23.parquet',
			],
			registered: ['avail-v6/5m/1h/2026-12-24T15.parquet'],
		});
	}, 120_000);

	it('registers the tiles the cascade just wrote, in the same minute', async () => {
		// The cascade Lambda has no D1 client: this cron is avail-v6's only
		// registrar, so a new tile is served once it's registered here.
		const at = Date.parse('2026-12-24T16:23:00Z');
		const newest = expectedCover('avail-v6/', false, at)
			.filter((e) => e.periodEnd.getTime() <= at - 2 * MIN)
			.sort((a, b) => b.periodEnd.getTime() - a.periodEnd.getTime())
			.filter((e, _, es) => e.periodEnd.getTime() === es[0].periodEnd.getTime());
		const keys = newest.map((e) => e.key).sort();
		expect(await registeredAfterTick(at, newest)).toEqual({ stranded: keys, registered: keys });
		expect(keys.length).toBeGreaterThan(0);
	}, 120_000);

	it('re-registers every stranded tile at minute 0', async () => {
		const tiles = [
			'avail-v6/5m/3h/2026-12-24T12.parquet',
			'avail-v6/6h/8d/2026-12-13.parquet',
			'smg-v1/6h/1d/2026-12-23.parquet',
		];
		expect(await registeredAfterTick(Date.parse('2026-12-24T16:00:00Z'))).toEqual({ stranded: tiles, registered: tiles });
	}, 120_000);
});

describe('health snapshot from the carried record', () => {
	/** The tick's stored snapshot, and one computed by listing, as before
	 *  `health_carry.ts` (an R2 view without `head`, and without `put` so
	 *  it writes nothing). */
	async function carriedAndListed(at: number, opts: MeasureOpts) {
		const { bucket, db, errors } = await measure(at, opts);
		expect(errors).toEqual([]);
		const stored = JSON.parse(bucket.objects.get(HEALTH_SNAPSHOT_KEY)!.body) as HealthSnapshot;
		const listed = await getHealthSnapshot({ list: bucket.list.bind(bucket), get: bucket.get.bind(bucket) }, db);
		return { stored, listed };
	}

	const del = (r2: CountingR2, at: number, ...keys: Array<[string, number]>) => {
		for (const [prefix, minutesBefore] of keys) {
			const t = at - minutesBefore * MIN, d = new Date(t);
			const name = `${isoDate(t)}/${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}`;
			for (const k of [...r2.objects.keys()]) if (k.startsWith(`${prefix}${name}.`)) r2.objects.delete(k);
		}
	};

	it('agrees with listing when minutes were never written', async () => {
		const at = Date.parse('2026-12-24T16:23:00Z');
		const { stored, listed } = await carriedAndListed(at, {
			afterSeed: (r2) => del(r2, at,
				['gbfs/status/', 10], ['gbfs/status/', 180], ['gbfs/status/', 23 * 60],
				['gbfs/heartbeat/', 20], ['gbfs/probe/v11/', 120], ['gbfs/probe/v11/', 9]),
		});
		expect([stored.feed.todayCount, stored.feed.backup?.latestPoll?.key]).toEqual([981, 'gbfs/probe/v11/2026-12-24/16-22.json']);
		expect(stored.feed).toEqual(listed.feed);
		expect(stored.compactions.hourly).toEqual(listed.compactions.hourly);
	}, 120_000);

	it('picks up a minute written late', async () => {
		const at = Date.parse('2026-12-24T16:23:00Z');
		const late = `gbfs/status/2026-12-24/16-19.json`;
		let body = '';
		const { stored, listed } = await carriedAndListed(at, {
			afterSeed: (r2) => { body = r2.objects.get(late)!.body; r2.objects.delete(late); },
			beforeTick: async (r2) => { r2.seed(late, body, new Date(at - 30_000)); },
		});
		expect(stored.feed.todayCount).toEqual(983);
		expect(stored.feed).toEqual(listed.feed);
	}, 120_000);
});
