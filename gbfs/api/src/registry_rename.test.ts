/// <reference types="node" />
import { createRequire } from 'node:module';
import type { ListShardsFilter, RecordedShard, ShardIndex } from 'pyrmts';
import { describe, expect, it } from 'vitest';
import { AliasedShardIndex, indexedKeys, registryNames, rekeyShards, RekeyRequestError, type RekeyMove } from './registry_rename';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/** D1 over `node:sqlite` with prod's DDL (`WITHOUT ROWID`, `gbfs/d1/schema.sql` + pyrmts'), seeded with pyramid
 *  `old`'s shards:
 *  - `a`: indexed from its current object (etag `e1`): 3 row groups, 2 fences, plus 1 fence from an older object (`e0`);
 *  - `b`: indexed from an older object (`stale`), so its index rows stay behind;
 *  - `c`: unindexed;
 *  and one shard of another pyramid. */
function seed() {
	const db = new DatabaseSync(':memory:');
	db.exec(`
		CREATE TABLE pyramid_shards (pyramid TEXT NOT NULL, tier TEXT NOT NULL, shard_dur TEXT NOT NULL DEFAULT '',
			period_start INTEGER NOT NULL, period_end INTEGER NOT NULL, key TEXT NOT NULL, written_at INTEGER NOT NULL,
			PRIMARY KEY (pyramid, tier, shard_dur, period_start)) WITHOUT ROWID;
		CREATE TABLE pyramid_rg_files (scope TEXT NOT NULL, key TEXT NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL,
			schema_fp TEXT NOT NULL, n_rgs INTEGER NOT NULL, filled_at INTEGER NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;
		CREATE TABLE pyramid_row_groups (scope TEXT NOT NULL, key TEXT NOT NULL, rg INTEGER NOT NULL, row_start INTEGER NOT NULL,
			num_rows INTEGER NOT NULL, stats TEXT NOT NULL, chunks TEXT NOT NULL, PRIMARY KEY (scope, key, rg)) WITHOUT ROWID;
		CREATE TABLE pyramid_rg_fences (scope TEXT NOT NULL, key TEXT NOT NULL, etag TEXT NOT NULL, col TEXT NOT NULL,
			lo NOT NULL, rg INTEGER NOT NULL, PRIMARY KEY (scope, key, etag, col, lo, rg)) WITHOUT ROWID;
	`);
	const shard = (pyramid: string, i: number, key: string) => db.prepare('INSERT INTO pyramid_shards VALUES (?, ?, ?, ?, ?, ?, ?)')
		.run(pyramid, '1m', '1d', i, i + 1, key, 7);
	const file = (key: string, etag: string, nRgs: number) => {
		db.prepare("INSERT INTO pyramid_rg_files VALUES ('', ?, ?, 100, 'fp', ?, 9)").run(key, etag, nRgs);
		for (let rg = 0; rg < nRgs; rg++) db.prepare("INSERT INTO pyramid_row_groups VALUES ('', ?, ?, ?, 10, '{}', '[]')").run(key, rg, rg * 10);
	};
	const fence = (key: string, etag: string, lo: string, rg: number) => db.prepare("INSERT INTO pyramid_rg_fences VALUES ('', ?, ?, 's2_cell', ?, ?)")
		.run(key, etag, lo, rg);
	shard('old', 0, 'old/a.parquet');
	shard('old', 1, 'old/b.parquet');
	shard('old', 2, 'old/c.parquet');
	shard('other', 0, 'other/a.parquet');
	file('old/a.parquet', 'e1', 3);
	fence('old/a.parquet', 'e1', 'x', 0);
	fence('old/a.parquet', 'e1', 'y', 2);
	fence('old/a.parquet', 'e0', 'x', 0);
	file('old/b.parquet', 'stale', 2);
	fence('old/b.parquet', 'stale', 'x', 0);
	file('other/a.parquet', 'e9', 1);

	type Stmt = { sql: string; args: unknown[]; bind: (...a: unknown[]) => Stmt; all: <T>() => Promise<{ results: T[] }> };
	const stmt = (sql: string, args: unknown[] = []): Stmt => ({
		sql, args, bind: (...a) => stmt(sql, a),
		all: async <T>() => ({ results: db.prepare(sql).all(...(args as never[])) as T[] }),
	});
	const d1 = {
		prepare: (sql: string) => stmt(sql),
		// D1 runs a batch as one transaction.
		batch: async (stmts: Stmt[]) => {
			db.exec('BEGIN');
			try {
				const out = stmts.map((s) => s.sql.startsWith('SELECT')
					? { results: db.prepare(s.sql).all(...(s.args as never[])), meta: {} }
					: { results: [], meta: { changes: Number(db.prepare(s.sql).run(...(s.args as never[])).changes) } });
				db.exec('COMMIT');
				return out;
			} catch (e) {
				db.exec('ROLLBACK');
				throw e;
			}
		},
	};
	const dump = () => ({
		shards: db.prepare('SELECT pyramid, key FROM pyramid_shards ORDER BY 1, 2').all().map((r: any) => `${r.pyramid} ${r.key}`),
		files: db.prepare('SELECT key, etag FROM pyramid_rg_files ORDER BY 1').all().map((r: any) => `${r.key} ${r.etag}`),
		rowGroups: db.prepare('SELECT key, COUNT(*) AS n FROM pyramid_row_groups GROUP BY 1 ORDER BY 1').all().map((r: any) => `${r.key} ${r.n}`),
		fences: db.prepare('SELECT key, etag, lo FROM pyramid_rg_fences ORDER BY 1, 2, 3').all().map((r: any) => `${r.key} ${r.etag} ${r.lo}`),
	});
	return { d1, dump, file };
}

const MOVES: RekeyMove[] = [
	{ from: 'old/a.parquet', to: 'new/a.parquet', etag: 'e1' },
	{ from: 'old/b.parquet', to: 'new/b.parquet', etag: 'e2' },
	{ from: 'old/c.parquet', to: 'new/c.parquet', etag: 'e3' },
];
const REQ = { from_pyramid: 'old', to_pyramid: 'new', moves: MOVES };
const rows = (shards: number, files: number, rowGroups: number, fences: number) => ({
	pyramid_shards: shards, pyramid_rg_files: files, pyramid_row_groups: rowGroups, pyramid_rg_fences: fences,
});
const SEEDED = {
	shards: ['old old/a.parquet', 'old old/b.parquet', 'old old/c.parquet', 'other other/a.parquet'],
	files: ['old/a.parquet e1', 'old/b.parquet stale', 'other/a.parquet e9'],
	rowGroups: ['old/a.parquet 3', 'old/b.parquet 2', 'other/a.parquet 1'],
	fences: ['old/a.parquet e0 x', 'old/a.parquet e1 x', 'old/a.parquet e1 y', 'old/b.parquet stale x'],
};

describe('rekeyShards', () => {
	it('moves each registry row, and the index rows of its current object, onto the new name and key', async () => {
		const { d1, dump } = seed();
		expect(await rekeyShards(d1, REQ)).toEqual({
			rows: rows(3, 1, 3, 2),
			perMove: [rows(1, 1, 3, 2), rows(1, 0, 0, 0), rows(1, 0, 0, 0)],
			unregistered: [],
			rowsWritten: 0,
			rowsRead: 0,
		});
		expect(dump()).toEqual({
			shards: ['new new/a.parquet', 'new new/b.parquet', 'new new/c.parquet', 'other other/a.parquet'],
			// `b`'s rows (an older object's) and `a`'s `e0` fence stay on the old keys, for `rgi_prune`.
			files: ['new/a.parquet e1', 'old/b.parquet stale', 'other/a.parquet e9'],
			rowGroups: ['new/a.parquet 3', 'old/b.parquet 2', 'other/a.parquet 1'],
			fences: ['new/a.parquet e1 x', 'new/a.parquet e1 y', 'old/a.parquet e0 x', 'old/b.parquet stale x'],
		});
	});

	it('a rerun moves nothing and reports the keys as unregistered', async () => {
		const { d1, dump } = seed();
		await rekeyShards(d1, REQ);
		const after = dump();
		expect(await rekeyShards(d1, REQ)).toEqual({
			rows: rows(0, 0, 0, 0),
			perMove: [rows(0, 0, 0, 0), rows(0, 0, 0, 0), rows(0, 0, 0, 0)],
			unregistered: ['old/a.parquet', 'old/b.parquet', 'old/c.parquet'],
			rowsWritten: 0,
			rowsRead: 0,
		});
		expect(dump()).toEqual(after);
	});

	it('a dry run counts the rows a run would move, writing nothing', async () => {
		const { d1, dump } = seed();
		expect(await rekeyShards(d1, { ...REQ, dry_run: true })).toEqual({
			rows: rows(3, 1, 3, 2),
			perMove: [rows(1, 1, 3, 2), rows(1, 0, 0, 0), rows(1, 0, 0, 0)],
			unregistered: [],
			rowsWritten: 0,
			rowsRead: 0,
			dryRun: true,
		});
		expect(dump()).toEqual(SEEDED);
	});

	it('refuses malformed requests before touching D1', async () => {
		const { d1, dump } = seed();
		const bad = (req: object) => rekeyShards(d1, req as never);
		await expect(bad({ ...REQ, to_pyramid: 'old' })).rejects.toThrow(new RekeyRequestError('from_pyramid and to_pyramid must differ'));
		await expect(bad({ ...REQ, from_pyramid: '' })).rejects.toThrow(new RekeyRequestError('from_pyramid and to_pyramid required'));
		await expect(bad({ ...REQ, moves: [] })).rejects.toThrow(new RekeyRequestError('moves required'));
		await expect(bad({ ...REQ, moves: Array(201).fill(MOVES[0]) })).rejects.toThrow(new RekeyRequestError('at most 200 moves per call, got 201'));
		await expect(bad({ ...REQ, moves: [{ from: 'old/a.parquet', to: 'old/a.parquet', etag: 'e1' }] }))
			.rejects.toThrow(new RekeyRequestError('bad move {"from":"old/a.parquet","to":"old/a.parquet","etag":"e1"}'));
		expect(dump()).toEqual(SEEDED);
	});
});

describe('indexedKeys', () => {
	it("lists the index's keys under a prefix, and no others", async () => {
		const { d1, file } = seed();
		// Neighbors of `old/` in key order: `old-x/` sorts before it, `old0/` at its range's end.
		file('old-x/a.parquet', 'e7', 1);
		file('old0/a.parquet', 'e8', 1);
		file('old/d.parquet', 'e4', 1);
		expect(await indexedKeys(d1, 'old/')).toEqual(['old/a.parquet', 'old/b.parquet', 'old/d.parquet']);
		expect(await indexedKeys(d1, 'other/')).toEqual(['other/a.parquet']);
		await expect(indexedKeys(d1, 'old')).rejects.toThrow(new RekeyRequestError(`prefix must end in '/', got "old"`));
	});
});

describe('AliasedShardIndex', () => {
	const shard = (key: string, periodStart: number): RecordedShard => ({
		tier: '1m', shardDur: '1d', periodStart: new Date(periodStart), periodEnd: new Date(periodStart + 1), key,
	});
	/** Registry rows by name: `new` holds the moved slots 0 and 1, `old` the unmoved 2, plus slot 1 (a batch that
	 *  committed between the two listings). */
	const byName: Record<string, RecordedShard[]> = {
		new: [shard('new/0', 0), shard('new/1', 1)],
		old: [shard('old/1', 1), shard('old/2', 2)],
		'avail-v6': [shard('avail-v6/0', 0)],
	};
	const asked: string[] = [];
	const inner: ShardIndex = {
		getWatermarks: async (p) => new Map(p === 'new' ? [['1m', new Date(5)]] : p === 'old' ? [['1m', new Date(9)], ['2m', new Date(3)]] : []),
		recordShard: async () => {},
		listShards: async (p: string, _f?: ListShardsFilter) => (asked.push(p), byName[p] ?? []),
	};
	const ALIASES = { new: ['old'] };
	const index = new AliasedShardIndex(inner, ALIASES);

	it('lists a renamed pyramid under both names, a slot under both coming from the new name', async () => {
		expect(registryNames('new', ALIASES)).toEqual(['new', 'old']);
		expect(registryNames('new')).toEqual(['new']);
		asked.length = 0;
		expect((await index.listShards('new')).map((s) => s.key)).toEqual(['new/0', 'new/1', 'old/2']);
		expect(asked).toEqual(['new', 'old']);
	});

	it('passes other pyramids through with one listing', async () => {
		asked.length = 0;
		expect((await index.listShards('avail-v6')).map((s) => s.key)).toEqual(['avail-v6/0']);
		expect(asked).toEqual(['avail-v6']);
	});

	it('merges watermarks, keeping the later of each', async () => {
		expect(await index.getWatermarks('new')).toEqual(new Map([['1m', new Date(9)], ['2m', new Date(3)]]));
	});
});
