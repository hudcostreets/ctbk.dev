/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { memStorage } from 'pyrmts';
import { describe, expect, it } from 'vitest';
import { createRgIndexTables, fillRgIndexKey, minIndexRgs, rgIndex, rgIndexStatus } from './rg_index';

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

async function setup() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('CREATE TABLE pyramid_shards (pyramid TEXT, key TEXT)');
	const db = d1(sqlite);
	const storage = memStorage();
	await storage.put(RIDES_KEY, SHARD);
	await storage.put(AVAIL_KEY, SHARD);
	return { sqlite, db, storage };
}

const tables = (sqlite: InstanceType<typeof DatabaseSync>) =>
	sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pyramid_r%' ORDER BY name").all().map((r) => r.name);

describe('rg_index', () => {
	it('exempts rides shards from the fill floor', () => {
		expect([RIDES_KEY, AVAIL_KEY, 'smg-v1/1h/32d/2026-11-01.parquet'].map(minIndexRgs)).toEqual([0, 512, 512]);
	});

	it('creates its three tables, idempotently', async () => {
		const { sqlite, db } = await setup();
		expect(await createRgIndexTables(db)).toBe(3);
		expect(await createRgIndexTables(db)).toBe(3);
		expect(tables(sqlite)).toEqual(['pyramid_rg_files', 'pyramid_rg_schemas', 'pyramid_row_groups']);
	});

	it('indexes a rides shard, skips an avail one under the floor, and reports a missing one', async () => {
		const { db, storage } = await setup();
		await createRgIndexTables(db);
		const etag = (await storage.head(RIDES_KEY))!.etag;
		const fills = await Promise.all([RIDES_KEY, AVAIL_KEY, 'rides/missing.parquet'].map((k) => fillRgIndexKey(db, storage, k)));
		expect(fills.map(({ ms: _, ...f }) => f)).toEqual([
			{ key: RIDES_KEY, indexed: { n_rgs: 3, etag } },
			{ key: AVAIL_KEY, indexed: null },
			{ key: 'rides/missing.parquet', gone: true },
		]);
		expect(await rgIndexStatus(db)).toEqual([{ prefix: 'rides', files: 1, row_groups: 3 }]);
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
});
