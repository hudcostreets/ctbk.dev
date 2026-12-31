/** The api worker's row-group index: pyrmts' `D1RowGroupIndex` (~/c/pyrmts/specs/done/d1-row-group-index.md), one
 *  D1 row per row group of each big shard, so serving a shard skips its footer. It replaced `rg_manifest`
 *  (`specs/done/rg-manifest.md`), keeping its fill floor and stats columns.
 *
 *  Tables: `pyramid_rg_files`, `pyramid_rg_schemas`, `pyramid_row_groups`, `pyramid_rg_fences` (`gbfs/d1/schema.sql`).
 *  The registry proxy's `rgi_*` ops (`ctbk gbfs rgi`) create, fill, prune and report them, through this worker's D1
 *  binding. */
import { fetchShardData, fillFromStorage, type IndexedFile, type Row, type RowGroupFill, type RowGroupIndex, type RowGroupQuery, type Storage } from 'pyrmts';
import { D1RowGroupIndex } from 'pyrmts-cfw';
import { acquireFooterSlot, FOOTER_SLOT_EXEMPT_BYTES } from './fetch_guard';

/** Shards under this many row groups aren't indexed: their sub-MB footers parse in tens of ms on the footer path,
 *  and the sub-day `avail-v6` tiles among them are superseded within hours by the next rung up, so their index rows
 *  would be written for a few reads. Exempt:
 *  - rides shards: rewritten monthly at most, and full coverage keeps the Home chart's concurrent region queries off
 *    the footer path;
 *  - `avail-v6` tiles of a day or longer (`avail-v6/<tier>/<N>d/…`): served only once registered, i.e. after their
 *    period has closed, then rewritten only by a repair (whose new etag fails the hit path's `If-Match`, which
 *    refills), and superseded no sooner than a day later. A 1-year station chart on the `1d` tier reads three of
 *    them (`256d`, `64d`, `16d`: 381, 134 and 34 row groups), all under the floor, so each would otherwise queue on
 *    `fetch_guard`'s one footer slot.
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
	return new D1RowGroupIndex(db, {
		statsCols: RG_INDEX_STATS_COLS,
		shouldFill: (key, metadata) => metadata.row_groups.length >= minIndexRgs(key),
		fences: true,
		onError,
	});
}

type D1RowGroupIndexOptions = NonNullable<ConstructorParameters<typeof D1RowGroupIndex>[1]>;

/** Create the index's tables (`IF NOT EXISTS`, so idempotent). */
export async function createRgIndexTables(db: D1Database): Promise<number> {
	const results = await db.batch(D1RowGroupIndex.schemaSql().map((sql) => db.prepare(sql)));
	return results.length;
}

export type RgIndexFill =
	| { key: string; indexed: { n_rgs: number; etag: string } | null; ms: number }
	| { key: string; gone: true; ms: number }
	| { key: string; error: string; ms: number };

/** Index one shard from storage (a `head`, a footer read, one D1 batch), and report what the index now holds for it:
 *  `indexed: null` when it's under the fill floor or not indexable (nested schema, codecs varying by row group). A
 *  failed fill is returned, not thrown, with D1's message as is. The footer parse holds `fetch_guard`'s slot, like a
 *  serving miss, so a backfill can't parse a big footer beside one in the same isolate. */
export async function fillRgIndexKey(db: D1Database, storage: Storage, key: string): Promise<RgIndexFill> {
	const t0 = Date.now();
	const ms = () => Date.now() - t0;
	const release = await acquireFooterSlot(30_000);
	try {
		if (!(await fillFromStorage(rgIndex(db), storage, key))) return { key, gone: true, ms: ms() };
	} catch (e) {
		return { key, error: e instanceof Error ? e.message : String(e), ms: ms() };
	} finally {
		release();
	}
	const indexed = await db
		.prepare("SELECT n_rgs, etag FROM pyramid_rg_files WHERE scope = '' AND key = ?1")
		.bind(key)
		.first<{ n_rgs: number; etag: string }>();
	return { key, indexed, ms: ms() };
}

/** Store a fill a writer built from the footer it just wrote (`rgi_put`; Python `PostRowGroupIndexSink`): one D1
 *  batch, which checks `fp` against the schema. The writer's own size floor decided to send it, so the read-side
 *  `shouldFill` floor doesn't apply. */
export async function putRgIndexFill(db: D1Database, fill: RowGroupFill): Promise<{ key: string; n_rgs: number }> {
	await rgIndex(db).put(fill);
	return { key: fill.key, n_rgs: fill.nRgs };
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
 *  falls through to, and that parse belongs under `fetch_guard`'s slot. */
class IndexReadFailed extends Error {}

export interface IndexedSegmentRead {
	index: RowGroupIndex;
	storage: Storage;
	keys: readonly string[];
	/** The bin range and cell filter, which prune row groups (in D1, then again by the synthetic footer's stats). */
	query: RowGroupQuery;
	/** `ctx.waitUntil`: index fills outlive the response. */
	waitUntil: (p: Promise<unknown>) => void;
	/** Accumulates where the read's time went, for the response's `Server-Timing`. */
	stats?: IndexedReadStats;
	/** Footer-path objects at most this size skip the footer slot (default `FOOTER_SLOT_EXEMPT_BYTES`). */
	slotExemptBytes?: number;
}

/** Wall-clock ms per phase of indexed segment reads, summed over a request's segments (they run concurrently, so a
 *  sum can exceed the request's wall time); key counts by path. */
export interface IndexedReadStats {
	lookupMs: number;
	hits: number;
	/** Footer-path keys that took `fetch_guard`'s slot, and those small enough to skip it. */
	footers: number;
	smallFooters: number;
	/** Waiting for the footer slot. */
	slotWaitMs: number;
	/** Footer-path reads, from the `head` on. */
	footerMs: number;
}

export const newIndexedReadStats = (): IndexedReadStats => ({ lookupMs: 0, hits: 0, footers: 0, smallFooters: 0, slotWaitMs: 0, footerMs: 0 });

/** Read one plan segment's shards through the row-group index. One D1 lookup covers the segment's keys. A hit reads
 *  only its candidate row groups, with no `head` and no footer, each range `If-Match` on the indexed etag. A miss,
 *  or a hit whose read fails (a shard rewritten since it was indexed), takes pyrmts' footer path, holding
 *  `fetch_guard`'s slot (one big footer parse per isolate at a time) unless the object is at most
 *  `FOOTER_SLOT_EXEMPT_BYTES`, and refills the index via `waitUntil`. */
export async function fetchSegmentIndexed({ index, storage, keys, query, waitUntil, stats, slotExemptBytes = FOOTER_SLOT_EXEMPT_BYTES }: IndexedSegmentRead): Promise<Row[]> {
	let hits: Map<string, IndexedFile>;
	const tLookup = performance.now();
	try {
		hits = await index.lookup(keys, query);
	} catch (e) {
		index.onError?.(e, 'lookup', keys);
		hits = new Map();
	}
	if (stats) stats.lookupMs += performance.now() - tLookup;
	// The lookup is done: pyrmts' own `lookup` call gets this key's hit (or none); fills and drops go to the index.
	const known = (hit: IndexedFile | undefined): RowGroupIndex => ({
		lookup: async (ks) => new Map(hit === undefined ? [] : ks.map((k) => [k, hit])),
		fill: (k, file) => index.fill(k, file),
		drop: (ks) => index.drop(ks),
		onError: (e, phase, ks) => index.onError?.(e, phase, ks),
	});
	const opts = { ...query, waitUntil };
	const footerPath = async (key: string): Promise<Row[]> => {
		const tHead = performance.now();
		// pyrmts' cold path starts with this `head`; hand it the result instead of a second round trip. Only once: a
		// read that conflicts (the shard was rewritten mid-read) re-`head`s for the new version.
		let first: Awaited<ReturnType<Storage['head']>> | undefined = await storage.head(key);
		// A missing object parses nothing either.
		const small = first === null || first.size <= slotExemptBytes;
		const headed: Storage = {
			...storage,
			head: async (k) => {
				if (k !== key || first === undefined) return storage.head(k);
				const h = first;
				first = undefined;
				return h;
			},
		};
		let slotWaitMs = 0;
		let release = () => {};
		if (!small) {
			const tWait = performance.now();
			release = await acquireFooterSlot();
			slotWaitMs = performance.now() - tWait;
		}
		if (stats) {
			if (small) stats.smallFooters += 1;
			else stats.footers += 1;
			stats.slotWaitMs += slotWaitMs;
		}
		try {
			return await fetchShardData(headed, key, { ...opts, rowGroupIndex: known(undefined) });
		} finally {
			release();
			if (stats) stats.footerMs += performance.now() - tHead - slotWaitMs;
		}
	};
	const noHead: Storage = { ...storage, head: async () => { throw new IndexReadFailed(); } };
	const perKey = await Promise.all(keys.map(async (key) => {
		const hit = hits.get(key);
		if (hit === undefined) return footerPath(key);
		if (stats) stats.hits += 1;
		try {
			return await fetchShardData(noHead, key, { ...opts, rowGroupIndex: known(hit) });
		} catch (e) {
			if (!(e instanceof IndexReadFailed)) throw e;
			return footerPath(key);
		}
	}));
	return perKey.flat();
}
