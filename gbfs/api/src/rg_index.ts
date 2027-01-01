/** The api worker's row-group index: pyrmts' `D1RowGroupIndex` (~/c/pyrmts/specs/done/d1-row-group-index.md), one
 *  D1 row per row group of each big shard, so serving a shard skips its footer. It replaced `rg_manifest`
 *  (`specs/done/rg-manifest.md`), keeping its fill floor and stats columns.
 *
 *  Tables: `pyramid_rg_files`, `pyramid_rg_schemas`, `pyramid_row_groups`, `pyramid_rg_fences` (`gbfs/d1/schema.sql`).
 *  The registry proxy's `rgi_*` ops (`ctbk gbfs rgi`) create, fill, prune and report them, through this worker's D1
 *  binding. */
import { fetchShardData, fillFromStorage, FooterTooLarge, type IndexedFile, type Row, type RowGroupFill, type RowGroupIndex, type RowGroupQuery, type Storage } from 'pyrmts';
import { D1RowGroupIndex, type FillWrites } from 'pyrmts-cfw';
import { FOOTER_REFUSALS_KEY, recentFooterRefusals, type FooterRefusal } from './health';

/** A footer longer than this is never parsed while serving: a shard whose footer is over it and isn't in the index
 *  is refused (`FooterTooLarge`, a 503), decided from the 64 KiB tail pyrmts reads first. Writers index every footer of
 *  at least their config's `rowGroupIndex.indexMinFooterBytes` (≤ this) before registering the shard, so only a shard
 *  written around that (an unindexed local write, a failed fill) is refused. hyparquet's object graph is ~10× a
 *  footer's bytes; the big rides shards' 7–8 MB footers, parsed concurrently, OOMed the 128 MB isolate. Every
 *  `rowGroupIndex.maxFooterBytes` in `configs/pyramids/` must equal it (`rg_index.test.ts`). */
export const MAX_FOOTER_BYTES = 1024 * 1024;

/** Shards under this many row groups aren't indexed when read: their sub-MB footers parse in tens of ms on the footer path,
 *  and the sub-day `avail-v6` tiles among them are superseded within hours by the next rung up, so their index rows
 *  would be written for a few reads. Exempt:
 *  - rides shards: rewritten monthly at most, and full coverage keeps the Home chart's concurrent region queries off
 *    the footer path;
 *  - `avail-v6` tiles of a day or longer (`avail-v6/<tier>/<N>d/…`): served only once registered, i.e. after their
 *    period has closed, then rewritten only by a repair (whose new etag fails the hit path's `If-Match`, which
 *    refills), and superseded no sooner than a day later. A 1-year station chart on the `1d` tier reads three of
 *    them (`256d`, `64d`, `16d`: 381, 134 and 34 row groups), all under the floor, so each would otherwise parse its
 *    footer on every cold read.
 *  Writers index the same shards at any footer size, per their configs' `rowGroupIndex` (rides'
 *  `indexMinFooterBytes: 0`, avail-v6's `alwaysIndexShards: 1d`); `fixtures/rgi-policy-cases.json` holds both to the
 *  same keys. */
export const MIN_INDEX_RGS = 512;
const AVAIL_DAY_RUNG = /^avail-v6\/[^/]+\/\d+d\//;
export const minIndexRgs = (key: string): number => (key.startsWith('rides/') || AVAIL_DAY_RUNG.test(key) ? 0 : MIN_INDEX_RGS);

/** Columns whose row-group min/max the index keeps: the bin column, and each pyramid family's cell column (rides and
 *  smg: `cell`; avail: `s2_cell`). A shard without one of them has no stats for it. */
export const RG_INDEX_STATS_COLS = ['dt', 'cell', 's2_cell'];

/** Index failures don't fail reads (pyrmts falls back to the footer path), so by default they're only logged. */
const logIndexError: NonNullable<D1RowGroupIndexOptions['onError']> = (e, phase, keys) => {
	const what = keys.length === 1 ? keys[0] : `${keys[0]} (+${keys.length - 1} more)`;
	console.warn(`rg_index ${phase} failed for ${what}: ${e instanceof Error ? e.message : String(e)}`);
};

/** `fences`: a fill also records, for each column a shard is sorted by, its row groups' first values
 *  (`pyramid_rg_fences`), so a lookup on a big sorted shard seeks the row groups a filter can match instead of
 *  scanning them all (pyrmts `specs/done/row-group-fences.md`). Avail tiles are sorted by `(s2_cell, dt)`. */
export function rgIndex(db: D1Database, onError: D1RowGroupIndexOptions['onError'] = logIndexError): D1RowGroupIndex {
	return new D1RowGroupIndex(db, rgIndexOptions(onError));
}

function rgIndexOptions(onError: D1RowGroupIndexOptions['onError']): D1RowGroupIndexOptions {
	return {
		statsCols: RG_INDEX_STATS_COLS,
		shouldFill: (key, metadata) => metadata.row_groups.length >= minIndexRgs(key),
		fences: true,
		onError,
	};
}

type D1RowGroupIndexOptions = NonNullable<ConstructorParameters<typeof D1RowGroupIndex>[1]>;

/** `rgIndex`, keeping the rows its last `put` wrote (pyrmts writes only the rows that differ from what's indexed).
 *  With `dryRun`, `put` only counts them (`diffCounts`) and `drop` does nothing, so it writes nothing. */
class CountingRgIndex extends D1RowGroupIndex {
	writes: FillWrites | null = null;

	constructor(db: D1Database, private readonly dryRun: boolean) {
		super(db, rgIndexOptions(logIndexError));
	}

	override async put(fill: RowGroupFill): Promise<FillWrites> {
		this.writes = this.dryRun ? await this.diffCounts(fill) : await super.put(fill);
		return this.writes;
	}

	override async drop(keys: readonly string[]): Promise<void> {
		if (!this.dryRun) await super.drop(keys);
	}
}

/** Create the index's tables (`IF NOT EXISTS`, so idempotent). */
export async function createRgIndexTables(db: D1Database): Promise<number> {
	const results = await db.batch(D1RowGroupIndex.schemaSql().map((sql) => db.prepare(sql)));
	return results.length;
}

export type RgIndexFill =
	| { key: string; indexed: { n_rgs: number; etag: string } | null; writes: FillWrites | null; ms: number }
	| { key: string; gone: true; ms: number }
	| { key: string; error: string; ms: number };

/** Index one shard from storage (a `head`, a footer read, one D1 batch), and report what the index holds for it and
 *  the rows the fill wrote, per table (`writes: null`: no fill, the shard being under the fill floor or not indexable,
 *  e.g. a nested schema or codecs varying by row group). With `dryRun` (`rgi_diff`), the rows it would write, and
 *  `indexed` as it stands: nothing is written, and a gone shard's entries stay. A failed fill is returned, not thrown,
 *  with D1's message as is. Uncapped (`MAX_FOOTER_BYTES` is for serving): this is the one place the worker parses a
 *  big footer, one per call, never on a user request. */
export async function fillRgIndexKey(db: D1Database, storage: Storage, key: string, dryRun = false): Promise<RgIndexFill> {
	const t0 = Date.now();
	const ms = () => Date.now() - t0;
	const index = new CountingRgIndex(db, dryRun);
	try {
		if (!(await fillFromStorage(index, storage, key))) return { key, gone: true, ms: ms() };
	} catch (e) {
		return { key, error: e instanceof Error ? e.message : String(e), ms: ms() };
	}
	const indexed = await db
		.prepare("SELECT n_rgs, etag FROM pyramid_rg_files WHERE scope = '' AND key = ?1")
		.bind(key)
		.first<{ n_rgs: number; etag: string }>();
	return { key, indexed, writes: index.writes, ms: ms() };
}

/** Store a fill a writer built from the footer it just wrote (`rgi_put`; Python `PostRowGroupIndexSink`): one D1
 *  batch, which checks `fp` against the schema and writes only the rows that differ from what's indexed (`writes`,
 *  per table). The writer's own size floor decided to send it, so the read-side `shouldFill` floor doesn't apply. */
export async function putRgIndexFill(db: D1Database, fill: RowGroupFill): Promise<{ key: string; n_rgs: number; writes: FillWrites }> {
	return { key: fill.key, n_rgs: fill.nRgs, writes: await rgIndex(db).put(fill) };
}

export interface RgIndexStatusRow {
	prefix: string;
	files: number;
	row_groups: number;
}

/** Indexed shards and row groups per top-level key prefix (`rides`, `avail-v6`, …), from the files table alone (its
 *  `n_rgs`), so it reads one row per shard, not per row group. */
export async function rgIndexStatus(db: D1Database): Promise<RgIndexStatusRow[]> {
	const { results } = await db
		.prepare(
			"SELECT substr(key, 1, instr(key, '/') - 1) AS prefix, COUNT(*) AS files, SUM(n_rgs) AS row_groups "
			+ 'FROM pyramid_rg_files GROUP BY prefix ORDER BY prefix',
		)
		.all<RgIndexStatusRow>();
	return results;
}

/** Registered keys of `pyramids` that the index lacks: what `ctbk gbfs rgi backfill` fills, e.g. after the monthly
 *  `rides-extend` registers new hashed shards. Meant for pyramids every shard of which is indexed (`minIndexRgs` 0,
 *  i.e. rides): a shard under the fill floor is never indexed, so it would stay pending. */
export async function rgIndexPending(db: D1Database, pyramids: readonly string[]): Promise<string[]> {
	if (!pyramids.length) return [];
	const { results } = await db
		.prepare(
			'SELECT DISTINCT s.key AS key FROM pyramid_shards s '
			+ "LEFT JOIN pyramid_rg_files r ON r.scope = '' AND r.key = s.key "
			+ `WHERE s.pyramid IN (${pyramids.map(() => '?').join(', ')}) AND r.key IS NULL ORDER BY s.key`,
		)
		.bind(...pyramids)
		.all<{ key: string }>();
	return results.map((r) => r.key);
}

/** Thrown by the hit path's `head`: pyrmts calls `head` only to start its footer path, which a failed index read
 *  falls through to, via `footerPath` (and its cap). */
class IndexReadFailed extends Error {}

/** The index calls a read makes: one batched lookup, then fills and drops for keys read on the footer path. */
export type SegmentIndex = Pick<D1RowGroupIndex, 'lookupMany' | 'fill' | 'drop' | 'onError'>;

/** One plan segment to read: its shard keys, and the bin range and cell filter, which prune row groups (in D1, then
 *  again by the synthetic footer's stats). */
export interface IndexedSegment {
	keys: readonly string[];
	query: RowGroupQuery;
}

export interface IndexedSegmentsRead {
	index: SegmentIndex;
	storage: Storage;
	segments: readonly IndexedSegment[];
	/** `ctx.waitUntil`: index fills outlive the response. */
	waitUntil: (p: Promise<unknown>) => void;
	/** Accumulates where the read's time went, for the response's `Server-Timing`. */
	stats?: IndexedReadStats;
	/** Footer-path reads refuse a longer footer (default `MAX_FOOTER_BYTES`). */
	maxFooterBytes?: number;
}

/** Wall-clock ms per phase of indexed segment reads (the footer path's is summed over keys, which run concurrently,
 *  so it can exceed the request's wall time); key counts by path. */
export interface IndexedReadStats {
	lookupMs: number;
	hits: number;
	/** Keys read on the footer path. */
	footers: number;
	/** Footer-path reads, from the tail read on. */
	footerMs: number;
}

export const newIndexedReadStats = (): IndexedReadStats => ({ lookupMs: 0, hits: 0, footers: 0, footerMs: 0 });

/** Read a plan's segments through the row-group index. One D1 batch (`lookupMany`) looks up every segment's keys,
 *  so a request makes one index round trip, however many segments it has. A hit reads only its candidate row groups,
 *  with no `head` and no footer, each range `If-Match` on the indexed etag. A miss, or a hit whose read fails (a
 *  shard rewritten since it was indexed), takes pyrmts' footer path, which refuses a footer over `maxFooterBytes`
 *  (`FooterTooLarge`) and otherwise parses it and refills the index via `waitUntil`. A failed batch makes every key
 *  a miss. Returns each segment's rows, in order. */
export async function fetchSegmentsIndexed({ index, storage, segments, waitUntil, stats, maxFooterBytes = MAX_FOOTER_BYTES }: IndexedSegmentsRead): Promise<Row[][]> {
	let hits: Map<string, IndexedFile>[];
	const tLookup = performance.now();
	try {
		hits = await index.lookupMany(segments.map(({ keys, query }) => ({ keys: [...keys], query })));
	} catch (e) {
		index.onError?.(e, 'lookup', segments.flatMap((seg) => seg.keys));
		hits = segments.map(() => new Map());
	}
	if (stats) stats.lookupMs += performance.now() - tLookup;
	// The lookup is done: pyrmts' own `lookup` call gets this key's hit (or none); fills and drops go to the index.
	const known = (hit: IndexedFile | undefined): RowGroupIndex => ({
		lookup: async (ks) => new Map(hit === undefined ? [] : ks.map((k) => [k, hit])),
		fill: (k, file) => index.fill(k, file),
		drop: (ks) => index.drop(ks),
		onError: (e, phase, ks) => index.onError?.(e, phase, ks),
	});
	const footerPath = async (key: string, opts: object): Promise<Row[]> => {
		const t = performance.now();
		if (stats) stats.footers += 1;
		try {
			return await fetchShardData(storage, key, { ...opts, rowGroupIndex: known(undefined) });
		} finally {
			if (stats) stats.footerMs += performance.now() - t;
		}
	};
	const noHead: Storage = { ...storage, head: async () => { throw new IndexReadFailed(); } };
	return Promise.all(segments.map(async ({ keys, query }, i) => {
		const opts = { ...query, waitUntil, maxFooterBytes };
		const perKey = await Promise.all(keys.map(async (key) => {
			const hit = hits[i].get(key);
			if (hit === undefined) return footerPath(key, opts);
			if (stats) stats.hits += 1;
			try {
				return await fetchShardData(noHead, key, { ...opts, rowGroupIndex: known(hit) });
			} catch (e) {
				if (!(e instanceof IndexReadFailed)) throw e;
				return footerPath(key, opts);
			}
		}));
		return perKey.flat();
	}));
}

/** One segment's `fetchSegmentsIndexed`. */
export async function fetchSegmentIndexed({ keys, query, ...read }: Omit<IndexedSegmentsRead, 'segments'> & IndexedSegment): Promise<Row[]> {
	const [rows] = await fetchSegmentsIndexed({ ...read, segments: [{ keys, query }] });
	return rows;
}

/** An isolate records a key's refusal at most this often, so a refused shard costs one R2 read and write per isolate
 *  per interval, not per request. */
export const FOOTER_REFUSAL_RECORD_MS = 10 * 60_000;

const refusalsRecorded = new Map<string, number>();

export function resetFooterRefusalsForTest(): void {
	refusalsRecorded.clear();
}

/** Record a refused shard for the health report: into `FOOTER_REFUSALS_KEY`, which keeps each key's latest refusal
 *  within the window. The health snapshot reads it (`footerRefusals`); `alerts.ts`'s `footer-refused` rule fires on
 *  any. Concurrent records can drop one another's entry; an isolate still refusing re-records it within
 *  `FOOTER_REFUSAL_RECORD_MS`. Run it via `waitUntil`. */
export async function recordFooterRefusal(r2: Pick<R2Bucket, 'get' | 'put'>, e: FooterTooLarge, now = Date.now()): Promise<void> {
	const last = refusalsRecorded.get(e.key);
	if (last !== undefined && now - last < FOOTER_REFUSAL_RECORD_MS) return;
	refusalsRecorded.set(e.key, now);
	console.error(`rg_index: refused ${e.key}: footer ${e.footerBytes} bytes > ${e.maxFooterBytes}, not indexed`);
	const obj = await r2.get(FOOTER_REFUSALS_KEY);
	const stored = obj ? (await obj.json<{ refusals: FooterRefusal[] }>()).refusals : [];
	const refusal = { key: e.key, footerBytes: e.footerBytes, maxFooterBytes: e.maxFooterBytes, at: new Date(now).toISOString() };
	const refusals = recentFooterRefusals([refusal, ...stored.filter((r) => r.key !== e.key)], now);
	await r2.put(FOOTER_REFUSALS_KEY, JSON.stringify({ refusals }));
}

/** The response to a request that met a footer it may not parse (`FooterTooLarge`): retryable, since the cause is an
 *  index entry missing for a shard a writer should have indexed, which an `rgi_fill` (or the writer's next tick)
 *  restores. Recorded for the health report's `footer-refused` rule (`recordFooterRefusal`). */
export function footerTooLargeResponse(e: FooterTooLarge, cors: string | null): Response {
	const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Retry-After': '60' };
	if (cors) headers['Access-Control-Allow-Origin'] = cors;
	return new Response(JSON.stringify({ error: `shard not indexed: ${e.key} (footer ${e.footerBytes} bytes > ${e.maxFooterBytes})` }), { status: 503, headers });
}
