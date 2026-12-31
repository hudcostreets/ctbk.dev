/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parquetMetadata } from 'hyparquet';
import { fetchShardData, memStorage, rowGroupFill, type RowGroupIndexPhase, type RowGroupQuery, type Storage } from 'pyrmts';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireFooterSlot, resetFooterSlotsForTest } from './fetch_guard';
import {
	createRgIndexTables,
	fetchSegmentIndexed,
	fillRgIndexKey,
	MIN_INDEX_RGS,
	minIndexRgs,
	newIndexedReadStats,
	putRgIndexFill,
	rgIndex,
	rgIndexPending,
	rgIndexStatus,
} from './rg_index';
import policy from './fixtures/rgi-policy-cases.json';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** D1 over `node:sqlite`: what `D1RowGroupIndex` and `rg_index.ts` call, with `batch` as one transaction (as D1 runs
 *  it). */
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
			db.exec('BEGIN');
			try {
				const out = [];
				for (const s of stmts) out.push(await s.all());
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

/** A cold read of `RIDES_KEY` for `QUERY_B` with the slot held until `release`: one `head` (pyrmts reuses it), then,
 *  only once the slot is free, the footer (the whole small file, within pyrmts' initial fetch) and the matching row
 *  group. */
const MISS_LOG = [`head ${RIDES_KEY}`, 'release', 'range 0', 'range 283'];

/** Reads `RIDES_KEY` for `QUERY_B` through the index, with index errors' phases in `errors`, `waitUntil`'s
 *  promises in `pending`, and the read's `stats`. */
function readB(db: D1Database, storage: Storage, slotExemptBytes?: number) {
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
		slotExemptBytes,
	});
	return { rows, errors, stats, settled: async () => { await rows; await Promise.all(pending); } };
}

/** `stats`' key counts, with each duration replaced by whether it's at least `minMs`. */
const statShape = ({ hits, footers, smallFooters, lookupMs, slotWaitMs, footerMs }: ReturnType<typeof newIndexedReadStats>, minSlotWaitMs = 0) => ({
	hits,
	footers,
	smallFooters,
	lookup: lookupMs >= 0,
	slotWaited: slotWaitMs >= minSlotWaitMs,
	footer: footerMs >= 0,
});

const tables = (sqlite: InstanceType<typeof DatabaseSync>) =>
	sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pyramid_r%' ORDER BY name").all().map((r) => r.name);

afterEach(resetFooterSlotsForTest);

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
		expect(fills.map(({ ms: _, ...f }) => f)).toEqual([
			{ key: RIDES_KEY, indexed: { n_rgs: 3, etag } },
			{ key: AVAIL_KEY, indexed: { n_rgs: 3, etag } },
			{ key: AVAIL_SUBDAY_KEY, indexed: null },
			{ key: 'rides/missing.parquet', gone: true },
		]);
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
		expect(statShape(stats)).toEqual({ hits: 1, footers: 0, smallFooters: 0, lookup: true, slotWaited: true, footer: true });
		expect([stats.slotWaitMs, stats.footerMs]).toEqual([0, 0]);
	});

	it("reads a miss's footer only once it holds the footer slot, then indexes it", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const log: string[] = [];
		const release = await acquireFooterSlot();
		const { rows, errors, stats, settled } = readB(db, traced(storage, log, { ranges: true }), 0);
		await new Promise((r) => setTimeout(r, 50));
		log.push('release');
		release();
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual(MISS_LOG);
		expect(errors).toEqual([]);
		expect(statShape(stats, 50)).toEqual({ hits: 0, footers: 1, smallFooters: 0, lookup: true, slotWaited: true, footer: true });
		expect(await rgIndexStatus(db)).toEqual([{ prefix: 'rides', files: 1, row_groups: 3 }]);
		const again: string[] = [];
		await readB(db, traced(storage, again)).settled();
		expect(again).toEqual([]);
	});

	it("reads a small miss's footer without the slot, reusing its `head`", async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const log: string[] = [];
		const release = await acquireFooterSlot();
		try {
			const { rows, errors, stats, settled } = readB(db, traced(storage, log, { ranges: true }), SHARD.length);
			await settled();
			expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
			expect(log).toEqual(MISS_LOG.filter((l) => l !== 'release'));
			expect(errors).toEqual([]);
			expect(statShape(stats)).toEqual({ hits: 0, footers: 0, smallFooters: 1, lookup: true, slotWaited: true, footer: true });
			expect(stats.slotWaitMs).toBe(0);
		} finally {
			release();
		}
	});

	it('falls back to the footer path, under the slot, when a hit\'s shard was rewritten, and reindexes it', async () => {
		const { sqlite, db, storage } = await setup();
		await createRgIndexTables(db);
		await fillRgIndexKey(db, storage, RIDES_KEY);
		const etag = (await storage.head(RIDES_KEY))!.etag;
		sqlite.exec("UPDATE pyramid_rg_files SET etag = 'stale'");
		const log: string[] = [];
		const release = await acquireFooterSlot();
		const { rows, errors, stats, settled } = readB(db, traced(storage, log), 0);
		await new Promise((r) => setTimeout(r, 50));
		log.push('release');
		release();
		await settled();
		expect(await rows).toEqual(await fetchShardData(storage, RIDES_KEY, QUERY_B));
		expect(log).toEqual([`head ${RIDES_KEY}`, 'release']);
		expect(errors).toEqual(['read']);
		expect(statShape(stats, 50)).toEqual({ hits: 1, footers: 1, smallFooters: 0, lookup: true, slotWaited: true, footer: true });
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

	it("stores a writer's fill as is: the same tables a read-side fill writes", async () => {
		const read = await setup();
		await createRgIndexTables(read.db);
		await fillRgIndexKey(read.db, read.storage, RIDES_KEY);
		const written = await setup();
		await createRgIndexTables(written.db);
		const etag = (await written.storage.head(RIDES_KEY))!.etag!;
		const fill = await rowGroupFill(RIDES_KEY, { etag, size: SHARD.length, metadata: parquetMetadata(SHARD.buffer.slice(SHARD.byteOffset, SHARD.byteOffset + SHARD.length)) }, { statsCols: ['dt', 'cell', 's2_cell'], now: () => 0 });
		expect(await putRgIndexFill(written.db, fill!)).toEqual({ key: RIDES_KEY, n_rgs: 3 });
		const dump = (sqlite: InstanceType<typeof DatabaseSync>) => ({
			files: sqlite.prepare('SELECT scope, key, etag, size, schema_fp, n_rgs FROM pyramid_rg_files').all(),
			rowGroups: sqlite.prepare('SELECT * FROM pyramid_row_groups ORDER BY rg').all(),
			schemas: sqlite.prepare('SELECT * FROM pyramid_rg_schemas').all(),
		});
		expect(dump(written.sqlite)).toEqual(dump(read.sqlite));
	});
});

describe('row-group index policy, shared with the writers', () => {
	it("indexes the same shards at any size as the writers' configs (`ctbk/pyramid_cascade/tests/test_rgi.py`)", () => {
		expect([...policy.always, ...policy.bySize].map((k) => [k, minIndexRgs(k)])).toEqual([
			...policy.always.map((k) => [k, 0]),
			...policy.bySize.map((k) => [k, MIN_INDEX_RGS]),
		]);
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
		expect(fill).toEqual({ key: SORTED_KEY, indexed: { n_rgs: 12, etag } });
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
		expect([log, errors, statShape(stats)]).toEqual([[], [], { hits: 1, footers: 0, smallFooters: 0, lookup: true, slotWaited: true, footer: true }]);

		// It sought them rather than scanning (both return the same rows): with row group 7's fence moved past `s:07`,
		// the seek ends at row group 6, so the read finds nothing.
		sqlite.prepare("UPDATE pyramid_rg_fences SET lo = 's:99' WHERE key = ? AND rg = 7").run(SORTED_KEY);
		expect([await read(), errors]).toEqual([[], []]);
	});
});
