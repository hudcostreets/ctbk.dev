/** The api worker's row-group index: pyrmts' `D1RowGroupIndex` (~/c/pyrmts/specs/done/d1-row-group-index.md), one
 *  D1 row per row group of each big shard, so serving a shard skips its footer. Replaces `rg_manifest`
 *  (`specs/rg-manifest.md`), whose fill floor and stats columns it keeps.
 *
 *  Tables: `pyramid_rg_files`, `pyramid_rg_schemas`, `pyramid_row_groups` (`gbfs/d1/schema.sql`). The registry
 *  proxy's `rgi_*` ops (`ctbk gbfs rgi`) create, fill, prune and report them, through this worker's D1 binding. */
import { fetchShardData, fillFromStorage, type IndexedFile, type Row, type RowGroupIndex, type RowGroupQuery, type Storage } from 'pyrmts';
import { D1RowGroupIndex } from 'pyrmts-cfw';
import { acquireFooterSlot } from './fetch_guard';

/** Shards under this many row groups aren't indexed: their sub-MB footers parse in tens of ms on the footer path,
 *  and for the avail pyramids they're the ones the Lambda cascade rewrites continuously (each rewrite would refill).
 *  Rides shards are exempt: they're rewritten monthly at most, and full coverage keeps the Home chart's concurrent
 *  region queries off the footer path (`rg_manifest.ts`, `MIN_FILL_RGS`). */
export const MIN_INDEX_RGS = 512;
export const minIndexRgs = (key: string): number => (key.startsWith('rides/') ? 0 : MIN_INDEX_RGS);

/** Columns whose row-group min/max the index keeps: the bin column, and each pyramid family's cell column (rides and
 *  smg: `cell`; avail: `s2_cell`). A shard without one of them has no stats for it. */
export const RG_INDEX_STATS_COLS = ['dt', 'cell', 's2_cell'];

/** Index failures don't fail reads (pyrmts falls back to the footer path), so by default they're only logged. */
const logIndexError: NonNullable<D1RowGroupIndexOptions['onError']> = (e, phase, keys) => {
	const what = keys.length === 1 ? keys[0] : `${keys[0]} (+${keys.length - 1} more)`;
	console.warn(`rg_index ${phase} failed for ${what}: ${e instanceof Error ? e.message : String(e)}`);
};

export function rgIndex(db: D1Database, onError: D1RowGroupIndexOptions['onError'] = logIndexError): D1RowGroupIndex {
	return new D1RowGroupIndex(db, {
		statsCols: RG_INDEX_STATS_COLS,
		shouldFill: (key, metadata) => metadata.row_groups.length >= minIndexRgs(key),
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

/** The migration backfill's work list: registered keys `rg_manifest` has filled that the index hasn't. `rg_manifest`
 *  applied the same fill floor, so this is the set of shards the index should hold before serving switches to it. */
export async function rgIndexPending(db: D1Database): Promise<string[]> {
	const { results } = await db
		.prepare(
			'SELECT DISTINCT f.key AS key FROM rg_manifest_fills f '
			+ 'JOIN pyramid_shards s ON s.pyramid = f.pyramid AND s.key = f.key '
			+ "LEFT JOIN pyramid_rg_files r ON r.scope = '' AND r.key = f.key "
			+ 'WHERE r.key IS NULL ORDER BY f.key',
		)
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
}

/** Read one plan segment's shards through the row-group index. One D1 lookup covers the segment's keys. A hit reads
 *  only its candidate row groups, with no `head` and no footer, each range `If-Match` on the indexed etag. A miss,
 *  or a hit whose read fails (a shard rewritten since it was indexed), takes pyrmts' footer path holding
 *  `fetch_guard`'s slot (one big footer parse per isolate at a time), and refills the index via `waitUntil`. */
export async function fetchSegmentIndexed({ index, storage, keys, query, waitUntil }: IndexedSegmentRead): Promise<Row[]> {
	let hits: Map<string, IndexedFile>;
	try {
		hits = await index.lookup(keys, query);
	} catch (e) {
		index.onError?.(e, 'lookup', keys);
		hits = new Map();
	}
	// The lookup is done: pyrmts' own `lookup` call gets this key's hit (or none); fills and drops go to the index.
	const known = (hit: IndexedFile | undefined): RowGroupIndex => ({
		lookup: async (ks) => new Map(hit === undefined ? [] : ks.map((k) => [k, hit])),
		fill: (k, file) => index.fill(k, file),
		drop: (ks) => index.drop(ks),
		onError: (e, phase, ks) => index.onError?.(e, phase, ks),
	});
	const opts = { ...query, waitUntil };
	const footerPath = async (key: string): Promise<Row[]> => {
		const release = await acquireFooterSlot();
		try {
			return await fetchShardData(storage, key, { ...opts, rowGroupIndex: known(undefined) });
		} finally {
			release();
		}
	};
	const noHead: Storage = { ...storage, head: async () => { throw new IndexReadFailed(); } };
	const perKey = await Promise.all(keys.map(async (key) => {
		const hit = hits.get(key);
		if (hit === undefined) return footerPath(key);
		try {
			return await fetchShardData(noHead, key, { ...opts, rowGroupIndex: known(hit) });
		} catch (e) {
			if (!(e instanceof IndexReadFailed)) throw e;
			return footerPath(key);
		}
	}));
	return perKey.flat();
}
