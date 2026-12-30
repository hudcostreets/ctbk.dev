/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { AVAIL_GENESIS, TIERS } from './avail_geo';
import { GC_DELETE_MAX, GcRequestError, gcCoverKeys, gcDelete, gcRows, type GcDb, type GcRow } from './registry_gc';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const H = 3_600_000;
const T0 = Date.parse('2026-04-07T00:00:00Z');

const row = (pyramid: string, tier: string, shardDur: string, start: number, end: number, file: string): [string, string, string, number, number, string, number] =>
	[pyramid, tier, shardDur, start, end, `${pyramid}/${tier}/${shardDur}/${file}.parquet`, end + 60_000];

/** D1 over `node:sqlite` with the prod `pyramid_shards` DDL (`WITHOUT ROWID`,
 *  PK `(pyramid, tier, shard_dur, period_start)`), seeded with five
 *  `avail-v6` rows and one `smg-v1` row. */
function seed() {
	const db = new DatabaseSync(':memory:');
	db.exec(`CREATE TABLE pyramid_shards (
		pyramid TEXT NOT NULL, tier TEXT NOT NULL, shard_dur TEXT NOT NULL,
		period_start INTEGER NOT NULL, period_end INTEGER NOT NULL, key TEXT NOT NULL, written_at INTEGER NOT NULL,
		PRIMARY KEY (pyramid, tier, shard_dur, period_start)
	) WITHOUT ROWID`);
	for (const r of [
		row('avail-v6', '1m', '1h', T0, T0 + H, '2026-04-07T00'),
		row('avail-v6', '1m', '1h', T0 + H, T0 + 2 * H, '2026-04-07T01'),
		row('avail-v6', '1m', '1d', T0, T0 + 24 * H, '2026-04-07'),
		row('avail-v6', '2m', '1h', T0, T0 + H, '2026-04-07T00'),
		row('avail-v6', '2m', '1h', T0 + H, T0 + 2 * H, '2026-04-07T01'),
		row('smg-v1', '1m', '1h', T0, T0 + H, '2026-04-07T00'),
	]) db.prepare('INSERT INTO pyramid_shards VALUES (?, ?, ?, ?, ?, ?, ?)').run(...r);
	type Stmt = { bind: (...a: unknown[]) => Stmt; all: () => Promise<{ results: unknown[] }> };
	const stmt = (sql: string, args: unknown[] = []): Stmt => ({
		bind: (...a) => stmt(sql, a),
		all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
	});
	const d1 = {
		prepare: (sql: string) => stmt(sql),
		batch: async (stmts: Stmt[]) => {
			const out = [];
			for (const s of stmts) out.push(await s.all());
			return out;
		},
	};
	const keys = (pyramid = 'avail-v6') => db.prepare('SELECT key FROM pyramid_shards WHERE pyramid = ? ORDER BY key').all(pyramid).map((r) => (r as { key: string }).key);
	return { db, d1: d1 as never as GcDb, keys };
}

const slots = (rows: GcRow[]) => rows.map((r) => `${r.tier}/${r.shard_dur}/${new Date(r.period_start).toISOString().slice(0, 13)}`);

describe('gcRows', () => {
	it('pages through one pyramid in primary-key order', async () => {
		const { d1 } = seed();
		const p1 = await gcRows(d1, 'avail-v6', { limit: 2 });
		expect(slots(p1.rows)).toEqual(['1m/1d/2026-04-07T00', '1m/1h/2026-04-07T00']);
		expect(p1.next).toEqual(['1m', '1h', T0]);
		const p2 = await gcRows(d1, 'avail-v6', { after: p1.next, limit: 2 });
		expect(slots(p2.rows)).toEqual(['1m/1h/2026-04-07T01', '2m/1h/2026-04-07T00']);
		const p3 = await gcRows(d1, 'avail-v6', { after: p2.next, limit: 2 });
		expect(slots(p3.rows)).toEqual(['2m/1h/2026-04-07T01']);
		expect(p3.next).toBeNull();
		expect(p3.rows).toEqual([{
			tier: '2m', shard_dur: '1h', period_start: T0 + H, period_end: T0 + 2 * H,
			key: 'avail-v6/2m/1h/2026-04-07T01.parquet', written_at: T0 + 2 * H + 60_000,
		}]);
	});

	it('a page that ends exactly at the last row returns a cursor, then an empty page', async () => {
		const { d1 } = seed();
		const p1 = await gcRows(d1, 'avail-v6', { limit: 5 });
		expect(p1.rows.length).toBe(5);
		expect(await gcRows(d1, 'avail-v6', { after: p1.next, limit: 5 })).toEqual({ rows: [], next: null });
	});

	it('resumes with a primary-key seek, not a scan', () => {
		const { db } = seed();
		const plan = db.prepare(
			'EXPLAIN QUERY PLAN SELECT tier FROM pyramid_shards WHERE pyramid = ? AND (tier, shard_dur, period_start) > (?, ?, ?) '
			+ 'ORDER BY tier, shard_dur, period_start LIMIT ?',
		).all('avail-v6', '1m', '1h', T0, 2).map((r) => (r as { detail: string }).detail);
		expect(plan).toEqual(['SEARCH pyramid_shards USING PRIMARY KEY (pyramid=? AND (tier,shard_dur,period_start)>(?,?,?))']);
	});

	it('refuses other pyramids and out-of-range limits or cursors', async () => {
		const { d1 } = seed();
		await expect(gcRows(d1, 'smg-v1')).rejects.toThrow(new GcRequestError('pyramid smg-v1 is not GC-managed (avail-v6)'));
		await expect(gcRows(d1, undefined)).rejects.toThrow(new GcRequestError('pyramid required'));
		await expect(gcRows(d1, 'avail-v6', { limit: 10_001 })).rejects.toThrow(new GcRequestError('limit must be an integer in [1, 10000]'));
		await expect(gcRows(d1, 'avail-v6', { after: ['1m', '1h'] })).rejects.toThrow(new GcRequestError('after must be [tier, shard_dur, period_start]'));
	});
});

describe('gcDelete', () => {
	const del = (tier: string, shardDur: string, start: number, file: string, pyramid = 'avail-v6') =>
		({ tier, shard_dur: shardDur, period_start: start, key: `${pyramid}/${tier}/${shardDur}/${file}.parquet` });

	it('deletes rows matching slot + key exactly; reports the rest as missing', async () => {
		const { d1, keys } = seed();
		const res = await gcDelete(d1, 'avail-v6', [
			del('1m', '1h', T0, '2026-04-07T00'),
			del('2m', '1h', T0 + H, '2026-04-07T01'),
			// Slot exists, but points at another key: kept.
			{ ...del('2m', '1h', T0, '2026-04-07T00'), key: 'avail-v6/2m/1h/2026-04-07T00.old.parquet' },
			// No such slot.
			del('1m', '1h', T0 + 2 * H, '2026-04-07T02'),
		], { cover: new Set() });
		expect(res).toEqual({
			pyramid: 'avail-v6',
			deleted: ['avail-v6/1m/1h/2026-04-07T00.parquet', 'avail-v6/2m/1h/2026-04-07T01.parquet'],
			missing: ['avail-v6/2m/1h/2026-04-07T00.old.parquet', 'avail-v6/1m/1h/2026-04-07T02.parquet'],
			refused: [],
		});
		expect(keys()).toEqual([
			'avail-v6/1m/1d/2026-04-07.parquet',
			'avail-v6/1m/1h/2026-04-07T01.parquet',
			'avail-v6/2m/1h/2026-04-07T00.parquet',
		]);
		expect(keys('smg-v1')).toEqual(['smg-v1/1m/1h/2026-04-07T00.parquet']);
	});

	it('refuses cover tiles and keys outside their slot; deletes the rest', async () => {
		const { d1, keys } = seed();
		const res = await gcDelete(d1, 'avail-v6', [
			del('1m', '1d', T0, '2026-04-07'),
			{ ...del('1m', '1h', T0, '2026-04-07T00'), key: 'avail-v6/2m/1h/2026-04-07T00.parquet' },
			{ ...del('1m', '1h', T0 + H, '2026-04-07T01'), key: 'gbfs/avail/agg=1m/cons=1m/2026-04-07/0100.parquet' },
			{ ...del('2m', '1h', T0, '2026-04-07T00'), key: 'avail-v6/2m/1h/x/2026-04-07T00.parquet' },
			del('2m', '1h', T0 + H, '2026-04-07T01'),
		], { cover: new Set(['avail-v6/1m/1d/2026-04-07.parquet']) });
		expect(res).toEqual({
			pyramid: 'avail-v6',
			deleted: ['avail-v6/2m/1h/2026-04-07T01.parquet'],
			missing: [],
			refused: [
				{ key: 'avail-v6/1m/1d/2026-04-07.parquet', reason: 'in-cover' },
				{ key: 'avail-v6/2m/1h/2026-04-07T00.parquet', reason: 'key-shape' },
				{ key: 'gbfs/avail/agg=1m/cons=1m/2026-04-07/0100.parquet', reason: 'key-shape' },
				{ key: 'avail-v6/2m/1h/x/2026-04-07T00.parquet', reason: 'key-shape' },
			],
		});
		expect(keys()).toEqual([
			'avail-v6/1m/1d/2026-04-07.parquet',
			'avail-v6/1m/1h/2026-04-07T00.parquet',
			'avail-v6/1m/1h/2026-04-07T01.parquet',
			'avail-v6/2m/1h/2026-04-07T00.parquet',
		]);
	});

	it('dry run reports without deleting', async () => {
		const { d1, keys } = seed();
		const res = await gcDelete(d1, 'avail-v6', [del('1m', '1h', T0, '2026-04-07T00'), del('1m', '1h', T0 + 2 * H, '2026-04-07T02')], { cover: new Set(), dryRun: true });
		expect(res).toEqual({
			pyramid: 'avail-v6',
			deleted: ['avail-v6/1m/1h/2026-04-07T00.parquet'],
			missing: ['avail-v6/1m/1h/2026-04-07T02.parquet'],
			refused: [],
			dryRun: true,
		});
		expect(keys().length).toBe(5);
	});

	it('refuses malformed or oversized requests whole', async () => {
		const { d1, keys } = seed();
		const one = [del('1m', '1h', T0, '2026-04-07T00')];
		const cover = new Set<string>();
		await expect(gcDelete(d1, 'smg-v1', [del('1m', '1h', T0, '2026-04-07T00', 'smg-v1')], { cover })).rejects.toThrow(new GcRequestError('pyramid smg-v1 is not GC-managed (avail-v6)'));
		await expect(gcDelete(d1, 'avail-v6', [], { cover })).rejects.toThrow(new GcRequestError('rows must be a non-empty array of at most 100'));
		await expect(gcDelete(d1, 'avail-v6', Array(GC_DELETE_MAX + 1).fill(one[0]), { cover })).rejects.toThrow(new GcRequestError('rows must be a non-empty array of at most 100'));
		await expect(gcDelete(d1, 'avail-v6', [...one, { ...one[0], period_start: '0' }], { cover })).rejects.toThrow(new GcRequestError('each row needs tier, shard_dur, period_start (integer ms) and key'));
		await expect(gcDelete(d1, 'avail-v6', [{ tier: '1m', shard_dur: '1h', period_start: T0 }], { cover })).rejects.toThrow(new GcRequestError('each row needs tier, shard_dur, period_start (integer ms) and key'));
		expect(keys().length).toBe(5);
	});
});

describe('gcCoverKeys', () => {
	it('is the expected min-cover of [genesis, now): max-rung tiles, then the trailing rungs', () => {
		const tiers = [{ name: '1m', bin: '1min', shards: ['5min', '1h'] }] as never;
		expect([...gcCoverKeys('avail-v6', tiers, new Date('2026-04-07T01:15:00Z'), new Date('2026-04-07T03:12:00Z'))]).toEqual([
			'avail-v6/1m/1h/2026-04-07T01.parquet',
			'avail-v6/1m/1h/2026-04-07T02.parquet',
			'avail-v6/1m/5min/2026-04-07T03-00.parquet',
			'avail-v6/1m/5min/2026-04-07T03-05.parquet',
		]);
	});

	it('uses the same ladder as the Python GC (`configs/pyramids/avail-v6.yaml`, `shards` + `lambda_shards`)', () => {
		const yaml = readFileSync(new URL('../../../configs/pyramids/avail-v6.yaml', import.meta.url), 'utf8');
		const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);
		const ladder = [...yaml.matchAll(/^ {2}- \{ name: (\w+), +bin: (\w+), +shards: \[([^\]]*)\](?:, lambda_shards: \[([^\]]*)\])? \}$/gm)]
			.map(([, name, bin, shards, ext]) => ({ name, bin, shards: [...list(shards), ...list(ext)] }));
		expect(ladder.length).toBe(15);
		expect(TIERS.map(({ name, bin, shards }) => ({ name, bin, shards }))).toEqual(ladder);
		expect(AVAIL_GENESIS.toISOString()).toBe('2026-04-07T01:15:00.000Z');
	});
});
