/** The api worker's row-group index: pyrmts' `D1RowGroupIndex` (~/c/pyrmts/specs/done/d1-row-group-index.md), one
 *  D1 row per row group of each big shard, so serving a shard skips its footer. Replaces `rg_manifest`
 *  (`specs/rg-manifest.md`), whose fill floor and stats columns it keeps.
 *
 *  Tables: `pyramid_rg_files`, `pyramid_rg_schemas`, `pyramid_row_groups` (`gbfs/d1/schema.sql`). The registry
 *  proxy's `rgi_*` ops (`ctbk gbfs rgi`) create, fill, prune and report them, through this worker's D1 binding. */
import { fillFromStorage, type Storage } from 'pyrmts';
import { D1RowGroupIndex } from 'pyrmts-cfw';

/** Shards under this many row groups aren't indexed: their sub-MB footers parse in tens of ms on the footer path,
 *  and for the avail pyramids they're the ones the Lambda cascade rewrites continuously (each rewrite would refill).
 *  Rides shards are exempt: they're rewritten monthly at most, and full coverage keeps the Home chart's concurrent
 *  region queries off the footer path (`rg_manifest.ts`, `MIN_FILL_RGS`). */
export const MIN_INDEX_RGS = 512;
export const minIndexRgs = (key: string): number => (key.startsWith('rides/') ? 0 : MIN_INDEX_RGS);

/** Columns whose row-group min/max the index keeps: the bin column, and each pyramid family's cell column (rides and
 *  smg: `cell`; avail: `s2_cell`). A shard without one of them has no stats for it. */
export const RG_INDEX_STATS_COLS = ['dt', 'cell', 's2_cell'];

export function rgIndex(db: D1Database, onError?: D1RowGroupIndexOptions['onError']): D1RowGroupIndex {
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
 *  failed fill is returned, not thrown, with D1's message as is. */
export async function fillRgIndexKey(db: D1Database, storage: Storage, key: string): Promise<RgIndexFill> {
	const t0 = Date.now();
	const ms = () => Date.now() - t0;
	try {
		if (!(await fillFromStorage(rgIndex(db), storage, key))) return { key, gone: true, ms: ms() };
	} catch (e) {
		return { key, error: e instanceof Error ? e.message : String(e), ms: ms() };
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
