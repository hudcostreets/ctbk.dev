/**
 * Per-request I/O timing: wrap a request's D1 database and R2 bucket so every call they make is timed, then report,
 * per backend, the wall time during which at least one call was in flight (`ms`: parallel calls count once, so a
 * request's wall time splits into D1 wait, R2 wait, both, and neither), the number of binding calls (an R2 body read
 * adds to the wait and the bytes, not the calls: it is the same `get`), and what the backend itself
 * reports (D1: SQL time and rows read, from each result's `meta`; R2: body bytes read). Written into each data
 * request's `ctbk_perf` point (`perf.ts`) and its `Server-Timing` header.
 *
 * Work a request defers (`waitUntil`) keeps using the wrapped handles after the point is written; only what overlaps
 * the request before then is counted.
 */

type Clock = () => number;

/** Wall time with ≥1 call in flight, and the number of calls (`time(…, false)`: timed, not counted). */
class Busy {
	calls = 0;
	private open = 0;
	private since = 0;
	private done = 0;

	constructor(private readonly now: Clock) {}

	async time<T>(call: () => Promise<T>, count = true): Promise<T> {
		if (this.open++ === 0) this.since = this.now();
		if (count) this.calls++;
		try {
			return await call();
		} finally {
			if (--this.open === 0) this.done += this.now() - this.since;
		}
	}

	/** Busy ms so far, including a call still in flight. */
	get ms(): number {
		return this.done + (this.open > 0 ? this.now() - this.since : 0);
	}
}

export interface IoTimes {
	d1: { ms: number; calls: number; sqlMs: number; rowsRead: number };
	r2: { ms: number; calls: number; bytes: number };
}

export class IoTiming {
	readonly d1: Busy;
	readonly r2: Busy;
	d1SqlMs = 0;
	d1RowsRead = 0;
	r2Bytes = 0;

	constructor(now: Clock = () => performance.now()) {
		this.d1 = new Busy(now);
		this.r2 = new Busy(now);
	}

	/** Add a D1 result's `meta` (`duration`: SQL ms; `rows_read`). */
	d1Meta(meta: unknown): void {
		const m = meta as { duration?: unknown; rows_read?: unknown } | undefined;
		if (typeof m?.duration === 'number') this.d1SqlMs += m.duration;
		if (typeof m?.rows_read === 'number') this.d1RowsRead += m.rows_read;
	}

	times(): IoTimes {
		return {
			d1: { ms: this.d1.ms, calls: this.d1.calls, sqlMs: this.d1SqlMs, rowsRead: this.d1RowsRead },
			r2: { ms: this.r2.ms, calls: this.r2.calls, bytes: this.r2Bytes },
		};
	}

	/** `Server-Timing` entries: `d1` and `r2` wait, with counts in `desc`. */
	serverTiming(): string {
		const { d1, r2 } = this.times();
		return [
			`d1;dur=${round1(d1.ms)};desc="${d1.calls} calls, ${d1.rowsRead} rows read, ${round1(d1.sqlMs)} ms SQL"`,
			`r2;dur=${round1(r2.ms)};desc="${r2.calls} calls, ${r2.bytes} bytes"`,
		].join(', ');
	}
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Call `target`'s methods with `target` as `this` (native bindings refuse a proxy as receiver). */
function forward(target: object, prop: string | symbol): unknown {
	const v = Reflect.get(target, prop, target);
	return typeof v === 'function' ? v.bind(target) : v;
}

const STATEMENT = Symbol('statement');

function timedStatement(stmt: D1PreparedStatement, io: IoTiming): D1PreparedStatement {
	return new Proxy(stmt, {
		get(target, prop) {
			if (prop === STATEMENT) return target;
			if (prop === 'bind') return (...values: unknown[]) => timedStatement(target.bind(...values), io);
			if (prop === 'all' || prop === 'run') {
				return async () => {
					const res = await io.d1.time(() => (target[prop] as () => Promise<{ meta?: unknown }>).call(target));
					io.d1Meta(res.meta);
					return res;
				};
			}
			if (prop === 'first' || prop === 'raw') {
				return (...args: unknown[]) => io.d1.time(() => (target[prop] as (...a: unknown[]) => Promise<unknown>).apply(target, args));
			}
			return forward(target, prop);
		},
	});
}

/** `db`, with every statement's `all` / `run` / `first` / `raw` and every `batch` timed into `io`. */
export function timedD1(db: D1Database, io: IoTiming): D1Database {
	return new Proxy(db, {
		get(target, prop) {
			if (prop === 'prepare') return (sql: string) => timedStatement(target.prepare(sql), io);
			if (prop === 'batch') {
				return async (stmts: D1PreparedStatement[]) => {
					const inner = stmts.map((s) => (s as unknown as Record<symbol, D1PreparedStatement>)[STATEMENT] ?? s);
					const results = await io.d1.time(() => target.batch(inner));
					for (const r of results) io.d1Meta(r.meta);
					return results;
				};
			}
			return forward(target, prop);
		},
	});
}

/** A `get` result whose body reads (`arrayBuffer` / `bytes` / `text` / `json`) are timed and their bytes counted:
 *  `text` and `json` read the bytes and decode them here, as R2 would (UTF-8). Still an `R2Object` (no body
 *  methods) when R2 returned one, e.g. on a failed precondition. */
function timedBody<T extends object>(obj: T, io: IoTiming): T {
	const body = obj as unknown as Partial<Pick<R2ObjectBody, 'arrayBuffer' | 'bytes'>>;
	const read = async (): Promise<ArrayBuffer> => {
		const buf = await io.r2.time(() => body.arrayBuffer!.call(obj), false);
		io.r2Bytes += buf.byteLength;
		return buf;
	};
	const text = async () => new TextDecoder().decode(await read());
	const reads: Record<string, () => Promise<unknown>> = {
		arrayBuffer: read,
		bytes: async () => new Uint8Array(await read()),
		text,
		json: async () => JSON.parse(await text()),
	};
	return new Proxy(obj, {
		get(target, prop) {
			if (typeof prop === 'string' && prop in reads && typeof body.arrayBuffer === 'function') return reads[prop];
			return forward(target, prop);
		},
	});
}

/** `bucket`, with `get` / `head` / `list` / `put` / `delete` timed into `io`, and `get` bodies' reads too. */
export function timedR2(bucket: R2Bucket, io: IoTiming): R2Bucket {
	return new Proxy(bucket, {
		get(target, prop) {
			if (prop === 'get') {
				return async (...args: Parameters<R2Bucket['get']>) => {
					const obj = await io.r2.time(() => target.get(...args));
					return obj === null ? null : timedBody(obj, io);
				};
			}
			if (prop === 'head' || prop === 'list' || prop === 'put' || prop === 'delete') {
				const call = Reflect.get(target, prop, target) as (...a: unknown[]) => Promise<unknown>;
				return (...args: unknown[]) => io.r2.time(() => call.apply(target, args));
			}
			return forward(target, prop);
		},
	});
}
