import { describe, expect, it } from 'vitest';
import { IoTiming, timedD1, timedR2 } from './io_timing';

function deferred<T>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

/** A D1 stand-in whose statements answer with the queued results, in order; `batch` records what it was given. */
function fakeD1(results: Promise<{ results: unknown[]; meta?: unknown }>[]) {
	const batches: unknown[][] = [];
	const statement = (sql: string): D1PreparedStatement => {
		const stmt = {
			sql,
			bind: () => stmt,
			all: () => results.shift()!,
			run: () => results.shift()!,
			first: async () => ({ x: 1 }),
		};
		return stmt as unknown as D1PreparedStatement;
	};
	const db = {
		prepare: statement,
		batch: async (stmts: unknown[]) => {
			batches.push(stmts);
			return stmts.map(() => ({ results: [], meta: { duration: 0.5, rows_read: 3 } }));
		},
	};
	return { db: db as unknown as D1Database, batches, statement };
}

describe('io_timing', () => {
	it('counts overlapping calls once, per backend', async () => {
		let t = 0;
		const io = new IoTiming(() => t);
		const a = deferred<{ results: unknown[]; meta?: unknown }>();
		const b = deferred<{ results: unknown[]; meta?: unknown }>();
		const db = timedD1(fakeD1([a.promise, b.promise]).db, io);
		const first = db.prepare('SELECT 1').all();
		t = 5;
		const second = db.prepare('SELECT 2').bind(1).all();
		t = 10;
		a.resolve({ results: [], meta: { duration: 1.5, rows_read: 10 } });
		await first;
		expect(io.d1.ms).toBe(10); // B still in flight: counted up to now
		t = 20;
		b.resolve({ results: [], meta: { duration: 2, rows_read: 4 } });
		await second;
		t = 30;
		const gap = deferred<R2ObjectBody | null>();
		const r2 = timedR2({ get: () => gap.promise } as unknown as R2Bucket, io);
		const got = r2.get('k');
		t = 35;
		gap.resolve(null);
		expect(await got).toBe(null);
		expect(io.times()).toEqual({
			d1: { ms: 20, calls: 2, sqlMs: 3.5, rowsRead: 14 },
			r2: { ms: 5, calls: 1, bytes: 0 },
		});
	});

	it('hands `batch` the underlying statements, and adds up its results\' meta', async () => {
		const io = new IoTiming(() => 0);
		const fake = fakeD1([]);
		const db = timedD1(fake.db, io);
		const results = await db.batch([db.prepare('A').bind(1), db.prepare('B')]);
		expect([results.length, fake.batches[0].map((s) => (s as { sql: string }).sql), io.times().d1]).toEqual([
			2, ['A', 'B'], { ms: 0, calls: 1, sqlMs: 1, rowsRead: 6 },
		]);
		expect([await db.prepare('C').first(), io.times().d1.calls]).toEqual([{ x: 1 }, 2]);
	});

	it('times R2 body reads and counts their bytes; an `R2Object` stays body-less', async () => {
		const io = new IoTiming(() => 0);
		const bodies: Record<string, string> = { a: 'héllo', m: '{"s:1":"c:1"}' };
		const bucket = {
			get: async (key: string) => (key in bodies
				? { key, arrayBuffer: async () => new TextEncoder().encode(bodies[key]).buffer }
				: { key }),
			head: async (key: string) => ({ key }),
		} as unknown as R2Bucket;
		const r2 = timedR2(bucket, io);
		const a = (await r2.get('a')) as R2ObjectBody;
		const reads = [(await a.arrayBuffer()).byteLength, await a.text(), (await a.bytes()).length];
		const map = await ((await r2.get('m')) as R2ObjectBody).json();
		const precondition = (await r2.get('b'))!;
		const head = await r2.head('c');
		// 'héllo' is 6 bytes (é is 2), read 3 times; the map 13 bytes. Four binding calls: body reads aren't calls.
		expect([a.key, reads, map, 'arrayBuffer' in precondition, head, io.times().r2]).toEqual([
			'a', [6, 'héllo', 6], { 's:1': 'c:1' }, false, { key: 'c' }, { ms: 0, calls: 4, bytes: 31 },
		]);
	});

	it('`Server-Timing`: each backend\'s wait, with its counts', async () => {
		let t = 0;
		const io = new IoTiming(() => t);
		const d = deferred<{ results: unknown[]; meta?: unknown }>();
		const db = timedD1(fakeD1([d.promise]).db, io);
		const q = db.prepare('SELECT 1').all();
		t = 12.34;
		d.resolve({ results: [], meta: { duration: 0.56, rows_read: 14 } });
		await q;
		expect(io.serverTiming()).toBe('d1;dur=12.3;desc="1 calls, 14 rows read, 0.6 ms SQL", r2;dur=0;desc="0 calls, 0 bytes"');
	});
});
