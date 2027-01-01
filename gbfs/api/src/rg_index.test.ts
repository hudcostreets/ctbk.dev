/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parquetMetadata } from 'hyparquet';
import { fetchShardData, FooterTooLarge, memStorage, parsePyramidYaml, rowGroupFill, type RowGroupFill, type RowGroupIndexPhase, type RowGroupQuery, type Storage } from 'pyrmts';
import type { FillWrites } from 'pyrmts-cfw';
import { afterEach, describe, expect, it } from 'vitest';
import {
	createRgIndexTables,
	fetchSegmentIndexed,
	fetchSegmentsIndexed,
	fillRgIndexKey,
	FOOTER_REFUSAL_RECORD_MS,
	footerTooLargeResponse,
	MAX_FOOTER_BYTES,
	MIN_INDEX_RGS,
	minIndexRgs,
	newIndexedReadStats,
	putRgIndexFill,
	recordFooterRefusal,
	resetFooterRefusalsForTest,
	rgIndex,
	rgIndexPending,
	rgIndexStatus,
	RG_INDEX_STATS_COLS,
} from './rg_index';
import { FOOTER_REFUSALS_KEY, getFooterRefusals, type HealthR2 } from './health';
import { IoTiming, timedD1 } from './io_timing';
import policy from './fixtures/rgi-policy-cases.json';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** D1 over `node:sqlite`: what `D1RowGroupIndex` and `rg_index.ts` call, with `batch` as one transaction (as D1 runs
 *  it), each result's `meta.changes` the rows its statement changed. */
function d1(db: InstanceType<typeof DatabaseSync>): D1Database {
	type Stmt = { bind: (...a: unknown[]) => Stmt; all: () => Promise<{ results: unknown[] }>; first: () => Promise<unknown>; run: () => Promise<{ meta: object }> };
	const stmt = (sql: string, args: unknown[] = []): Stmt => ({
		bind: (...a) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
		first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
		run: async () => (db.prepare(sql).run(...(args as never[])), { meta: {} }),
	});
	return {
		prepare: (sql: string) => stmt(sql),
		batch: async (stmts: Stmt[]) => {
			const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
			db.exec('BEGIN');
			try {
				const out = [];
				for (const s of stmts) {
					const before = changes();
					const { results } = await s.all();
					out.push({ results, meta: { changes: changes() - before } });
				}
				db.exec('COMMIT');
				return out;
			} catch (e) {
				db.exec('ROLLBACK');
				throw e;
			}
		},
	} as unknown as D1Database;
}

// 6 rows in 3 row groups of 2: cells `s:a`, `s:b`, `s:c`, one per row group; `dt` as plain INT64 epoch ms (2025-06-10
// 13:00 and 13:15 UTC), as every prod pyramid stores it (pyarrow, `row_group_size=2`, snappy).
const SHARD = new Uint8Array(readFileSync(new URL('./fixtures/rides-3rg.parquet', import.meta.url)));
const RIDES_KEY = 'rides/start/15m/1d/2025-06-10.0123456789ab.parquet';
const AVAIL_KEY = 'avail-v6/15m/1d/2025-06-10.parquet';
const AVAIL_SUBDAY_KEY = 'avail-v6/15m/12h/2025-06-10T12.parquet';

async function setup() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('CREATE TABLE pyramid_shards (pyramid TEXT, key TEXT)');
	const db = d1(sqlite);
	const storage = memStorage();
	await storage.put(RIDES_KEY, SHARD);
	await storage.put(AVAIL_KEY, SHARD);
	await storage.put(AVAIL_SUBDAY_KEY, SHARD);
	return { sqlite, db, storage };
}

/** `storage` with each `head` recorded in `log` (the footer path starts with one; an index hit makes none), and with
 *  `ranges`, each range read as `range <start>`. */
const traced = (storage: Storage, log: string[], { ranges = false } = {}): Storage => ({
	...storage,
	head: async (key) => {
		log.push(`head ${key}`);
		return storage.head(key);
	},
	getRange: async (key, start, end, opts) => {
		if (ranges) log.push(`range ${start}`);
		return storage.getRange(key, start, end, opts);
	},
});

const QUERY_B: RowGroupQuery = {
	binCol: 'dt',
	range: { from: new Date('2025-06-10T00:00Z'), to: new Date('2025-06-11T00:00Z') },
	filters: [{ col: 'cell', values: ['s:b'] }],
};

/** A cold read of `RIDES_KEY` for `QUERY_B`: a `head`, the footer (the whole small file, within pyrmts' initial
 *  fetch) and the matching row group. */
const MISS_LOG = [`head ${RIDES_KEY}`, 'range 0', 'range 283'];

/** Reads `RIDES_KEY` for `QUERY_B` through the index, with index errors' phases in `errors`, `waitUntil`'s
 *  promises in `pending`, and the read's `stats`. */
function readB(db: D1Database, storage: Storage, maxFooterBytes?: number) {
	const errors: RowGroupIndexPhase[] = [];
	const pending: Promise<unknown>[] = [];
	const stats = newIndexedReadStats();
	const rows = fetchSegmentIndexed({
		index: rgIndex(db, (_e, phase) => errors.push(phase)),
		storage,
		keys: [RIDES_KEY],
		query: QUERY_B,
		waitUntil: (p) => pending.push(p),
		stats,
		maxFooterBytes,
	});
	return { rows, errors, stats, settled: async () => { await rows; await Promise.all(pending); } };
}

/** `stats`' key counts, with each duration replaced by whether it was recorded. */
const statShape = ({ hits, footers, lookupMs, footerMs }: ReturnType<typeof newIndexedReadStats>) => ({
	hits,
	footers,
	lookup: lookupMs >= 0,
	footer: footerMs >= 0,
});

const tables = (sqlite: InstanceType<typeof DatabaseSync>) =>
	sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pyramid_r%' ORDER BY name").all().map((r) => r.name);

afterEach(resetFooterRefusalsForTest);

describe('rg_index', () => {
	it('creates its four tables, idempotently', async () => {
		const { sqlite, db } = await setup();
		expect(await createRgIndexTables(db)).toBe(4);
		expect(await createRgIndexTables(db)).toBe(4);
		expect(tables(sqlite)).toEqual(['pyramid_rg_fences', 'pyramid_rg_files', 'pyramid_rg_schemas', 'pyramid_row_groups']);
	});

	it('indexes a rides shard and a 1d avail tile, skips a sub-day avail one under the floor, and reports a missing one', async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const etag = (await storage.head(RIDES_KEY))!.etag;
		const fills = await Promise.all([RIDES_KEY, AVAIL_KEY, AVAIL_SUBDAY_KEY, 'rides/missing.parquet'].map((k) => fillRgIndexKey(db, storage, k)));
		// Both indexed shards have the same schema; whichever fill's batch runs first writes its row.
		const schemas = fills.map((f) => ('writes' in f && f.writes ? f.writes.schemas : 0));
		expect([fills.map(({ ms: _, ...f }) => ('writes' in f && f.writes ? { ...f, writes: { ...f.writes, schemas: null } } : f)), schemas.reduce((a, b) => a + b)]).toEqual([[
			{ key: RIDES_KEY, indexed: { n_rgs: 3, etag }, writes: { files: 1, schemas: null, rowGroups: 3, fences: 0 } },
			{ key: AVAIL_KEY, indexed: { n_rgs: 3, etag }, writes: { files: 1, schemas: null, rowGroups: 3, fences: 0 } },
			{ key: AVAIL_SUBDAY_KEY, indexed: null, writes: null },
			{ key: 'rides/missing.parquet', gone: true },
		], 1]);
		expect(await rgIndexStatus(db)).toEqual([
			{ prefix: 'avail-v6', files: 1, row_groups: 3 },
			{ prefix: 'rides', files: 1, row_groups: 3 },
		]);
	});

	it('keeps `cell` and `dt` stats, so a lookup prunes to the matching row group', async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		const hit = (cells: string[], from: string, to: string) => rgIndex(db)
			.lookup([RIDES_KEY], { binCol: 'dt', range: { from: new Date(from), to: new Date(to) }, filters: [{ col: 'cell', values: cells }] })
			.then((m) => m.get(RIDES_KEY)!.metadata.row_groups.map((g) => Number(g.num_rows)));
		expect(await hit(['s:b'], '2025-06-10T00:00Z', '2025-06-11T00:00Z')).toEqual([2]);
		expect(await hit(['s:a', 's:c'], '2025-06-10T00:00Z', '2025-06-11T00:00Z')).toEqual([2, 2]);
		expect(await hit(['s:b'], '2025-06-11T00:00Z', '2025-06-12T00:00Z')).toEqual([]);
	});

	it("returns a failed fill with D1's message, writing nothing", async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		const failing = { ...db, batch: async () => { throw new Error('D1_ERROR: string or blob too big: SQLITE_TOOBIG'); } } as unknown as D1Database;
		const { ms: _, ...fill } = await fillRgIndexKey(failing, storage, RIDES_KEY) as { ms: number };
		expect(fill).toEqual({ key: RIDES_KEY, error: 'D1_ERROR: string or blob too big: SQLITE_TOOBIG' });
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM pyramid_row_groups').get()).toEqual({ n: 0 });
	});

	it('prunes keys no `pyramid_shards` row references', async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		const kept = 'rides/end/15m/1d/2025-06-10.ba9876543210.parquet';
		await storage.put(kept, SHARD);
		sqlite.prepare('INSERT INTO pyramid_shards VALUES (?, ?)').run('rides-end', kept);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		await fillRgIndexKey(db, storage, kept);
		expect(await rgIndex(db).pruneOrphans({ shardsTable: 'pyramid_shards', limit: 25 })).toEqual([RIDES_KEY]);
		expect(await rgIndexStatus(db)).toEqual([{ prefix: 'rides', files: 1, row_groups: 3 }]);
	});

	it("lists the given pyramids' registered keys that the index lacks", async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		const [indexed, pending, other] = ['a', 'b', 'c'].map((h) => `rides/start/15m/1d/2025-06-10.${h.repeat(12)}.parquet`);
		const endKey = 'rides/end/15m/1d/2025-06-10.dddddddddddd.parquet';
		for (const key of [indexed, pending]) sqlite.prepare('INSERT INTO pyramid_shards VALUES (?, ?)').run('rides-start', key);
		sqlite.prepare('INSERT INTO pyramid_shards VALUES (?, ?)').run('rides-end', endKey);
		// A candidate build registers a key under a second pyramid name; another pyramid's key isn't asked for.
		sqlite.prepare('INSERT INTO pyramid_shards VALUES (?, ?)').run('rides-cand-start', pending);
		sqlite.prepare('INSERT INTO pyramid_shards VALUES (?, ?)').run('rides-cand-start', other);
		await storage.put(indexed, SHARD);
		await fillRgIndexKey(db, storage, indexed);
		expect(await rgIndexPending(db, ['rides-start', 'rides-end'])).toEqual([endKey, pending]);
		expect(await rgIndexPending(db, ['rides-start'])).toEqual([pending]);
		expect(await rgIndexPending(db, [])).toEqual([]);
	});

	it("reads a hit's matching row groups with no `head` and no footer", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		const log: string[] = [];
		const { rows, errors, stats, settled } = readB(db, traced(storage, log));
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect((await rows).map((r) => r.cell)).toEqual(['s:b', 's:b']);
		expect(log).toEqual([]);
		expect(errors).toEqual([]);
		expect(statShape(stats)).toEqual({ hits: 1, footers: 0, lookup: true, footer: true });
		expect(stats.footerMs).toBe(0);
	});

	it("reads a miss's footer, then indexes it", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const log: string[] = [];
		const { rows, errors, stats, settled } = readB(db, traced(storage, log, { ranges: true }));
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual(MISS_LOG);
		expect(errors).toEqual([]);
		expect(statShape(stats)).toEqual({ hits: 0, footers: 1, lookup: true, footer: true });
		expect(await rgIndexStatus(db)).toEqual([{ prefix: 'rides', files: 1, row_groups: 3 }]);
		const again: string[] = [];
		await readB(db, traced(storage, again)).settled();
		expect(again).toEqual([]);
	});

	it("refuses a miss whose footer is over the cap, from the first read alone, and doesn't index it", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const log: string[] = [];
		const footerBytes = new DataView(SHARD.buffer, SHARD.byteOffset + SHARD.length - 8, 4).getUint32(0, true);
		const { rows, errors, stats, settled } = readB(db, traced(storage, log, { ranges: true }), footerBytes - 1);
		await expect(rows).rejects.toEqual(new FooterTooLarge(RIDES_KEY, footerBytes, footerBytes - 1));
		await settled().catch(() => {});
		expect(log).toEqual([`head ${RIDES_KEY}`, 'range 0']);
		expect(errors).toEqual(['footer-too-large']);
		expect(statShape(stats)).toEqual({ hits: 0, footers: 1, lookup: true, footer: true });
		expect(await rgIndexStatus(db)).toEqual([]);
	});

	it('serves a hit whatever its footer size: the cap is only for footers it would parse', async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		const log: string[] = [];
		const { rows, errors, settled } = readB(db, traced(storage, log), 1);
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual([]);
		expect(errors).toEqual([]);
	});

	it("falls back to the footer path when a hit's shard was rewritten, and reindexes it", async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		const etag = (await storage.head(RIDES_KEY))!.etag;
		sqlite.exec("UPDATE pyramid_rg_files SET etag = 'stale'");
		const log: string[] = [];
		const { rows, errors, stats, settled } = readB(db, traced(storage, log));
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual([`head ${RIDES_KEY}`]);
		expect(errors).toEqual(['read']);
		expect(statShape(stats)).toEqual({ hits: 1, footers: 1, lookup: true, footer: true });
		expect(sqlite.prepare('SELECT etag FROM pyramid_rg_files').all()).toEqual([{ etag }]);
	});

	it('serves from the footer path when the lookup fails', async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		sqlite.exec('DROP TABLE pyramid_row_groups');
		const log: string[] = [];
		const { rows, errors, settled } = readB(db, traced(storage, log));
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual([`head ${RIDES_KEY}`]);
		expect(errors).toEqual(['lookup', 'fill']);
	});

	it("looks up every segment's keys in one D1 call", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		await Promise.all([RIDES_KEY, AVAIL_KEY].map((k) => fillRgIndexKey(db, storage, k)));
		const io = new IoTiming(() => 0);
		const log: string[] = [];
		const stats = newIndexedReadStats();
		const queryC: RowGroupQuery = { ...QUERY_B, filters: [{ col: 'cell', values: ['s:c'] }] };
		const rows = await fetchSegmentsIndexed({
			index: rgIndex(timedD1(db, io)),
			storage: traced(storage, log),
			segments: [{ keys: [RIDES_KEY], query: QUERY_B }, { keys: [AVAIL_KEY], query: queryC }],
			waitUntil: () => {},
			stats,
		});
		expect(rows).toEqual([await fetchShardData(storage, RIDES_KEY, QUERY_B), await fetchShardData(storage, AVAIL_KEY, queryC)]);
		expect(rows.map((seg) => seg.map((r) => r.cell))).toEqual([['s:b', 's:b'], ['s:c', 's:c']]);
		expect([io.times().d1.calls, log, statShape(stats)]).toEqual([1, [], { hits: 2, footers: 0, lookup: true, footer: true }]);
	});

	it('reads every segment on the footer path when the batched lookup fails, reporting it once with all keys', async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await Promise.all([RIDES_KEY, AVAIL_KEY].map((k) => fillRgIndexKey(db, storage, k)));
		sqlite.exec('DROP TABLE pyramid_row_groups');
		const errors: [RowGroupIndexPhase, readonly string[]][] = [];
		const log: string[] = [];
		const rows = await fetchSegmentsIndexed({
			index: rgIndex(db, (_e, phase, keys) => errors.push([phase, keys])),
			storage: traced(storage, log),
			segments: [{ keys: [RIDES_KEY], query: QUERY_B }, { keys: [AVAIL_KEY], query: QUERY_B }],
			waitUntil: () => {},
		});
		expect(rows).toEqual([await fetchShardData(storage, RIDES_KEY, QUERY_B), await fetchShardData(storage, AVAIL_KEY, QUERY_B)]);
		expect([log.sort(), errors.filter(([phase]) => phase === 'lookup')]).toEqual([
			[`head ${AVAIL_KEY}`, `head ${RIDES_KEY}`],
			[['lookup', [RIDES_KEY, AVAIL_KEY]]],
		]);
	});

	it("stores a writer's fill as is: the same tables a read-side fill writes", async () => {
		const read = await setup();
		await createRgIndexTables(read.db);
		await fillRgIndexKey(read.db, read.storage, RIDES_KEY);
		const written = await setup();
		await createRgIndexTables(written.db);
		const etag = (await written.storage.head(RIDES_KEY))!.etag!;
		const fill = await rowGroupFill(RIDES_KEY, { etag, size: SHARD.length, metadata: parquetMetadata(SHARD.buffer.slice(SHARD.byteOffset, SHARD.byteOffset + SHARD.length)) }, { statsCols: ['dt', 'cell', 's2_cell'], now: () => 0 });
		expect(await putRgIndexFill(written.db, fill!)).toEqual({ key: RIDES_KEY, n_rgs: 3, writes: { files: 1, schemas: 1, rowGroups: 3, fences: 0 } });
		const dump = (sqlite: InstanceType<typeof DatabaseSync>) => ({
			files: sqlite.prepare('SELECT scope, key, etag, size, schema_fp, n_rgs FROM pyramid_rg_files').all(),
			rowGroups: sqlite.prepare('SELECT * FROM pyramid_row_groups ORDER BY rg').all(),
			schemas: sqlite.prepare('SELECT * FROM pyramid_rg_schemas').all(),
		});
		expect(dump(written.sqlite)).toEqual(dump(read.sqlite));
	});

	it('refuses with a retryable 503 naming the shard, and records a refused key at most once per interval', async () => {
		const e = new FooterTooLarge(RIDES_KEY, 7_900_000, 1_048_576);
		const res = footerTooLargeResponse(e, 'https://ctbk.dev');
		expect([res.status, Object.fromEntries(res.headers)]).toEqual([503, {
			'access-control-allow-origin': 'https://ctbk.dev',
			'content-type': 'application/json',
			'retry-after': '60',
		}]);
		expect(await res.json()).toEqual({ error: `shard not indexed: ${RIDES_KEY} (footer 7900000 bytes > 1048576)` });
		const stored = new Map<string, string>();
		const puts: unknown[] = [];
		const r2 = {
			get: async (k: string) => (stored.has(k) ? { json: async () => JSON.parse(stored.get(k)!) } : null),
			put: async (k: string, v: string) => { stored.set(k, v); puts.push(JSON.parse(v)); return null; },
		} as unknown as R2Bucket;
		const AVAIL_BIG = 'avail-v6/15m/32d/2026-06-04.parquet';
		const old = { key: 'smg-v1/1h/32d/2026-01-01.parquet', footerBytes: 2_000_000, maxFooterBytes: 1_048_576, at: '2026-12-30T10:59:59.000Z' };
		stored.set(FOOTER_REFUSALS_KEY, JSON.stringify({ refusals: [old] }));
		const t0 = Date.parse('2026-12-30T12:00:00Z');
		await recordFooterRefusal(r2, e, t0);
		await recordFooterRefusal(r2, e, t0 + FOOTER_REFUSAL_RECORD_MS - 1);
		await recordFooterRefusal(r2, new FooterTooLarge(AVAIL_BIG, 6_000_000, 1_048_576), t0 + 60_000);
		await recordFooterRefusal(r2, e, t0 + FOOTER_REFUSAL_RECORD_MS);
		const rides = (at: string) => ({ key: RIDES_KEY, footerBytes: 7_900_000, maxFooterBytes: 1_048_576, at });
		const avail = { key: AVAIL_BIG, footerBytes: 6_000_000, maxFooterBytes: 1_048_576, at: '2026-12-30T12:01:00.000Z' };
		expect(puts).toEqual([
			{ refusals: [rides('2026-12-30T12:00:00.000Z')] },
			{ refusals: [avail, rides('2026-12-30T12:00:00.000Z')] },
			{ refusals: [rides('2026-12-30T12:10:00.000Z'), avail] },
		]);
		expect(await getFooterRefusals(r2 as unknown as HealthR2, t0 + 62 * 60_000)).toEqual([rides('2026-12-30T12:10:00.000Z')]);
	});
});

describe('row-group index policy, shared with the writers', () => {
	it("indexes the same shards at any size as the writers' configs (`ctbk/pyramid_cascade/tests/test_rgi.py`)", () => {
		expect([...policy.always, ...policy.bySize].map((k) => [k, minIndexRgs(k)])).toEqual([
			...policy.always.map((k) => [k, 0]),
			...policy.bySize.map((k) => [k, MIN_INDEX_RGS]),
		]);
	});

	it("serves under each config's footer cap, indexed by columns the lookups prune", () => {
		const blocks = Object.fromEntries(['avail-v6', 'smg-v1', 'rides-start', 'rides-end'].map((name) => [
			name,
			parsePyramidYaml(readFileSync(new URL(`../../../configs/pyramids/${name}.yaml`, import.meta.url), 'utf8')).rowGroupIndex,
		]));
		const block = (cell: string) => ({ indexMinFooterBytes: 256 * 1024, maxFooterBytes: MAX_FOOTER_BYTES, statsCols: ['dt', cell] });
		expect(blocks).toEqual({
			'avail-v6': { ...block('s2_cell'), alwaysIndexShards: '1d' },
			'smg-v1': block('s2_cell'),
			'rides-start': { ...block('cell'), indexMinFooterBytes: 0 },
			'rides-end': { ...block('cell'), indexMinFooterBytes: 0 },
		});
		expect(Object.values(blocks).flatMap((b) => b!.statsCols!).filter((c) => !RG_INDEX_STATS_COLS.includes(c))).toEqual([]);
	});
});

// 24 rows in 12 row groups of 2, sorted by `cell` (`s:00`…`s:11`, one per row group), `dt` as in `SHARD`.
const SORTED = new Uint8Array(readFileSync(new URL('./fixtures/rides-12rg.parquet', import.meta.url)));
const SORTED_KEY = 'rides/start/15m/1d/2025-06-11.0123456789ab.parquet';

describe('row-group fences', () => {
	it("records a sorted shard's fences when filled, and seeks them to read one cell", async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await storage.put(SORTED_KEY, SORTED);
		const etag = (await storage.head(SORTED_KEY))!.etag;
		const { ms: _, ...fill } = await fillRgIndexKey(db, storage, SORTED_KEY);
		expect(fill).toEqual({ key: SORTED_KEY, indexed: { n_rgs: 12, etag }, writes: { files: 1, schemas: 1, rowGroups: 12, fences: 12 } });
		expect(sqlite.prepare('SELECT etag, col, lo, rg FROM pyramid_rg_fences WHERE key = ? ORDER BY col, rg').all(SORTED_KEY)).toEqual(
			Array.from({ length: 12 }, (_, rg) => ({ etag, col: 'cell', lo: `s:${String(rg).padStart(2, '0')}`, rg })),
		);

		const log: string[] = [];
		const errors: RowGroupIndexPhase[] = [];
		const stats = newIndexedReadStats();
		const query: RowGroupQuery = { ...QUERY_B, filters: [{ col: 'cell', values: ['s:07'] }] };
		const read = () => fetchSegmentIndexed({
			index: rgIndex(db, (_e, phase) => errors.push(phase)),
			storage: traced(storage, log),
			keys: [SORTED_KEY],
			query,
			waitUntil: () => {},
			stats,
		});
		const rows = await read();
		expect(rows).toEqual(await fetchShardData(storage, SORTED_KEY, query));
		expect(rows.map((r) => r.cell)).toEqual(['s:07', 's:07']);
		expect([log, errors, statShape(stats)]).toEqual([[], [], { hits: 1, footers: 0, lookup: true, footer: true }]);

		// It sought them rather than scanning (both return the same rows): with row group 7's fence moved past `s:07`,
		// the seek ends at row group 6, so the read finds nothing.
		sqlite.prepare("UPDATE pyramid_rg_fences SET lo = 's:99' WHERE key = ? AND rg = 7").run(SORTED_KEY);
		expect([await read(), errors]).toEqual([[], []]);
	});
});

describe('rows a fill writes', () => {
	// The 12-row-group shard, fenced on `cell`: n = 12 row groups and 12 fences. A fill writes only the rows that differ
	// from what's indexed (pyrmts `specs/done/d1-rg-index-diff-put.md`; before it, every re-fill deleted and re-inserted
	// all 4n + 2). `put` reports them per table, and they add up to `total_changes()`, which is what D1 bills as rows
	// written for these tables (no secondary indexes). Whatever a re-fill writes, it leaves the index a fresh fill would.
	type Row = [number, number, number, unknown, unknown];
	type Fence = [string, number, unknown];
	const metadata = () => parquetMetadata(SORTED.buffer.slice(SORTED.byteOffset, SORTED.byteOffset + SORTED.length));
	const fillOf = async (opts: { etag?: string; statsCols?: string[] } = {}): Promise<RowGroupFill> =>
		(await rowGroupFill(SORTED_KEY, { etag: opts.etag ?? 'e1', size: SORTED.length, metadata: metadata() }, { statsCols: opts.statsCols ?? RG_INDEX_STATS_COLS, now: () => 0 }))!;
	const rows = (fill: RowGroupFill): Row[] => fill.rowGroups.flatMap((c) => JSON.parse(c) as Row[]);
	const fences = (fill: RowGroupFill): Fence[] => (fill.fences ?? []).flatMap((c) => JSON.parse(c) as Fence[]);
	const withoutFences = ({ fences: _, ...fill }: RowGroupFill): RowGroupFill => fill;
	/** The file rewritten (`etag`): row groups `changed` hold one more row, and those from `keep` on are gone. */
	const rewritten = (fill: RowGroupFill, etag: string, changed: number[], keep = fill.nRgs): RowGroupFill => ({
		...fill,
		etag,
		nRgs: keep,
		rowGroups: [JSON.stringify(rows(fill).filter(([rg]) => rg < keep).map(([rg, start, n, stats, chunks]) => [rg, start, changed.includes(rg) ? n + 1 : n, stats, chunks]))],
		fences: [JSON.stringify(fences(fill).filter(([, rg]) => rg < keep))],
	});

	async function indexed(...fills: RowGroupFill[]) {
		const sqlite = new DatabaseSync(':memory:');
		const db = d1(sqlite);
		await createRgIndexTables(db);
		const changes = () => (sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
		const written: FillWrites[] = [];
		for (const fill of fills) {
			const before = changes();
			const { writes } = await putRgIndexFill(db, fill);
			expect(Object.values(writes).reduce((a, b) => a + b)).toBe(changes() - before);
			written.push(writes);
		}
		const dump = {
			files: sqlite.prepare('SELECT scope, key, etag, size, schema_fp, n_rgs FROM pyramid_rg_files').all(),
			rowGroups: sqlite.prepare('SELECT * FROM pyramid_row_groups ORDER BY rg').all(),
			fences: sqlite.prepare('SELECT * FROM pyramid_rg_fences ORDER BY col, rg').all(),
		};
		return { written, dump };
	}

	const w = (files: number, rowGroups: number, fences: number): FillWrites => ({ files, schemas: 0, rowGroups, fences });
	it.each([
		['identical', async (base: RowGroupFill) => base, w(0, 0, 0)],
		// Dec 31 2026's refill of 312 avail-v6 tiles: 5.65M rows written, 1.56M of them fences.
		['adding fences to an indexed file', async (base: RowGroupFill) => base, w(0, 0, 12), withoutFences],
		['with fewer stats columns', async () => fillOf({ statsCols: ['cell'] }), w(0, 12, 0)],
		// `etag` is in the fences' key, so a rewritten file's fences are all deleted and inserted again.
		['of the file rewritten, 2 row groups changed', async (base: RowGroupFill) => rewritten(base, 'e2', [3, 7]), w(1, 2, 24)],
		['of the file rewritten, the last 4 row groups gone', async (base: RowGroupFill) => rewritten(base, 'e2', [], 8), w(1, 4, 20)],
	] as const)('re-fill %s', async (_name, next, expected, prior: (f: RowGroupFill) => RowGroupFill = (f) => f) => {
		const base = await fillOf();
		expect([rows(base).length, fences(base).length]).toEqual([12, 12]);
		const fill = await next(base);
		const { written, dump } = await indexed(prior(base), fill);
		const fresh = await indexed(fill);
		expect([written[1], dump]).toEqual([expected, fresh.dump]);
	});

	it('first fill: every row group and fence, the files row, and the schema; a replay writes nothing', async () => {
		const base = await fillOf();
		expect((await indexed(base, base)).written).toEqual([{ files: 1, schemas: 1, rowGroups: 12, fences: 12 }, w(0, 0, 0)]);
	});

	it('`rgi_diff` counts the rows `rgi_fill` would write, and writes none', async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await storage.put(SORTED_KEY, SORTED);
		const etag = (await storage.head(SORTED_KEY))!.etag;
		const dump = () => ['pyramid_rg_files', 'pyramid_row_groups', 'pyramid_rg_fences'].map((t) => sqlite.prepare(`SELECT * FROM ${t}`).all());
		const diff = async (key: string, from: Storage = storage) => {
			const { ms: _, ...res } = await fillRgIndexKey(db, from, key, true) as { ms: number };
			return res;
		};
		const empty = dump();
		expect([await diff(SORTED_KEY), dump()]).toEqual([{ key: SORTED_KEY, indexed: null, writes: { files: 1, schemas: 1, rowGroups: 12, fences: 12 } }, empty]);

		await fillRgIndexKey(db, storage, SORTED_KEY);
		const filled = dump();
		expect([await diff(SORTED_KEY), dump()]).toEqual([{ key: SORTED_KEY, indexed: { n_rgs: 12, etag }, writes: w(0, 0, 0) }, filled]);

		// Gone from storage: a fill drops its entries; a diff leaves them.
		expect([await diff(SORTED_KEY, memStorage()), dump()]).toEqual([{ key: SORTED_KEY, gone: true }, filled]);
	});
});
