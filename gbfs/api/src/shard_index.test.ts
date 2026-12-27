import { Miniflare } from 'miniflare';
import { D1ShardIndex } from 'pyrmts-cfw';
import { RowsRead } from 'tk-cfw';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearWatermarks, shardIndex, WATERMARK_TTL_MS } from './shard_index';

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-27T00:00:00Z');

let mf: Miniflare;
let raw: D1Database;
beforeAll(async () => {
	mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("") } }', d1Databases: { DB: 'shard-index' } });
	raw = await mf.getD1Database('DB');
	for (const sql of D1ShardIndex.schemaSql()) await raw.exec(sql.replace(/\s+/g, ' '));
	const seed = new D1ShardIndex(raw);
	for (let h = 0; h < 4; h++) {
		const periodStart = new Date(T0 + h * HOUR);
		await seed.recordShard({ pyramidName: 'p', tier: '1m', shardDur: '1h', periodStart, periodEnd: new Date(periodStart.getTime() + HOUR), key: `p/1m/1h/${h}.parquet` });
	}
});
afterAll(async () => { await mf.dispose(); });
beforeEach(() => { clearWatermarks(); });

const range = { from: new Date(T0), to: new Date(T0 + 4 * HOUR) };

describe('shardIndex', () => {
	it("charges each request's listShards to that request's binding", async () => {
		const a = new RowsRead();
		const b = new RowsRead();
		expect((await shardIndex(a.wrap(raw)).listShards('p', { range })).map((s) => s.key)).toEqual([
			'p/1m/1h/0.parquet', 'p/1m/1h/1.parquet', 'p/1m/1h/2.parquet', 'p/1m/1h/3.parquet',
		]);
		const readByA = a.total;
		await shardIndex(b.wrap(raw)).listShards('p', { range });
		expect(readByA).toBeGreaterThan(0);
		expect([a.total, b.total]).toEqual([readByA, readByA]);
	});

	it('caches watermarks across requests for the TTL, charging only the request whose query fills it', async () => {
		let now = T0;
		const opts = { now: () => now };
		const [a, b, c] = [new RowsRead(), new RowsRead(), new RowsRead()];
		const first = await shardIndex(a.wrap(raw), opts).getWatermarks('p');
		expect(first.get('1m@1h')).toEqual(new Date(T0 + 4 * HOUR));
		expect(a.queries.length).toBe(1);

		now += WATERMARK_TTL_MS - 1;
		expect(await shardIndex(b.wrap(raw), opts).getWatermarks('p')).toEqual(first);
		expect(b.queries).toEqual([]);

		now += 1;
		expect(await shardIndex(c.wrap(raw), opts).getWatermarks('p')).toEqual(first);
		expect(c.queries.length).toBe(1);
	});

	it('shares an in-flight watermark query between concurrent requests', async () => {
		const [a, b] = [new RowsRead(), new RowsRead()];
		const [wa, wb] = await Promise.all([
			shardIndex(a.wrap(raw)).getWatermarks('p'),
			shardIndex(b.wrap(raw)).getWatermarks('p'),
		]);
		expect(wb).toBe(wa);
		expect([a.queries.length, b.queries.length]).toEqual([1, 0]);
	});
});
