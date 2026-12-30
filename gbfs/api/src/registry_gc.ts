/** Registry-proxy ops for the min-cover GC (`pyrmts_ops.gc_sweep`, through
 *  `ctbk.pyramid_cascade.d1_http.ProxyGcRegistry`), so its reads and deletes
 *  run on the worker's D1 binding rather than D1 REST, the path that diverged
 *  on 2026-07-28 (`specs/gc-legacy-pyramids.md`).
 *
 *  - `gc_rows`: one page of a pyramid's `pyramid_shards` rows, in primary-key
 *    order, resuming after the previous page's last slot (a PK seek, so each
 *    page reads only its own rows).
 *  - `gc_delete`: delete rows each named by its full primary key and its key,
 *    so a row is deleted only if the slot still points at that exact key.
 *
 *  Both serve only `GC_PYRAMIDS`. `gc_delete` refuses a row whose key isn't
 *  its slot's (`<prefix><tier>/<shard_dur>/….parquet`) or that is in the
 *  pyramid's current expected min-cover: the GC never deletes cover tiles, so
 *  either means the caller planned against another ladder. */

import { listExpectedShards, type Pyramid, type Tier } from 'pyrmts';

interface Stmt {
	bind(...args: unknown[]): Stmt;
	all<T = unknown>(): Promise<{ results?: T[] }>;
}
export interface GcDb {
	prepare(sql: string): Stmt;
	batch<T = unknown>(stmts: Stmt[]): Promise<{ results?: T[] }[]>;
}

/** Pyramids the GC may read and delete → their key prefix. Only
 *  template-keyed (hashless) pyramids: the GC's eligibility is "registered
 *  key not among the expected cover's template keys". */
export const GC_PYRAMIDS: Record<string, string> = { 'avail-v6': 'avail-v6/' };

export const GC_ROWS_DEFAULT = 5000;
export const GC_ROWS_MAX = 10_000;
export const GC_DELETE_MAX = 100;

export interface GcRow {
	tier: string;
	shard_dur: string;
	period_start: number;
	period_end: number;
	key: string;
	written_at: number;
}
/** A `pyramid_shards` primary key, minus the pyramid. */
export type GcSlot = [tier: string, shardDur: string, periodStart: number];

/** A malformed or out-of-scope request (HTTP 400). */
export class GcRequestError extends Error {}

function gcPrefix(pyramid: unknown): string {
	if (typeof pyramid !== 'string' || !pyramid) throw new GcRequestError('pyramid required');
	const prefix = GC_PYRAMIDS[pyramid];
	if (prefix === undefined) throw new GcRequestError(`pyramid ${pyramid} is not GC-managed (${Object.keys(GC_PYRAMIDS).join(', ')})`);
	return prefix;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function isSlot(v: unknown): v is GcSlot {
	return Array.isArray(v) && v.length === 3 && isStr(v[0]) && isStr(v[1]) && Number.isSafeInteger(v[2]);
}

const COLS = 'tier, shard_dur, period_start, period_end, key, written_at';

export async function gcRows(
	db: GcDb,
	pyramid: unknown,
	{ after, limit = GC_ROWS_DEFAULT }: { after?: unknown; limit?: unknown } = {},
): Promise<{ rows: GcRow[]; next: GcSlot | null }> {
	gcPrefix(pyramid);
	if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > GC_ROWS_MAX) {
		throw new GcRequestError(`limit must be an integer in [1, ${GC_ROWS_MAX}]`);
	}
	if (after !== undefined && after !== null && !isSlot(after)) {
		throw new GcRequestError('after must be [tier, shard_dur, period_start]');
	}
	const stmt = after
		? db.prepare(
			`SELECT ${COLS} FROM pyramid_shards WHERE pyramid = ? AND (tier, shard_dur, period_start) > (?, ?, ?) `
			+ 'ORDER BY tier, shard_dur, period_start LIMIT ?',
		).bind(pyramid, ...(after as GcSlot), limit)
		: db.prepare(`SELECT ${COLS} FROM pyramid_shards WHERE pyramid = ? ORDER BY tier, shard_dur, period_start LIMIT ?`)
			.bind(pyramid, limit);
	const rows = (await stmt.all<GcRow>()).results ?? [];
	const last = rows[rows.length - 1];
	return { rows, next: rows.length === limit && last ? [last.tier, last.shard_dur, last.period_start] : null };
}

export interface GcDeleteRow {
	tier: string;
	shard_dur: string;
	period_start: number;
	key: string;
}

export interface GcDeleteResult {
	pyramid: string;
	/** Keys whose rows were deleted (with `dryRun`: would be). */
	deleted: string[];
	/** Keys with no row at that slot pointing at them (already deleted, or re-pointed). */
	missing: string[];
	refused: { key: string; reason: 'key-shape' | 'in-cover' }[];
	dryRun?: boolean;
}

function isDeleteRow(v: unknown): v is GcDeleteRow {
	const r = v as GcDeleteRow;
	return typeof r === 'object' && r !== null && isStr(r.tier) && isStr(r.shard_dur) && Number.isSafeInteger(r.period_start) && isStr(r.key);
}

export async function gcDelete(
	db: GcDb,
	pyramid: unknown,
	rows: unknown,
	{ cover, dryRun = false }: { cover: ReadonlySet<string>; dryRun?: boolean },
): Promise<GcDeleteResult> {
	const prefix = gcPrefix(pyramid);
	if (!Array.isArray(rows) || rows.length === 0 || rows.length > GC_DELETE_MAX) {
		throw new GcRequestError(`rows must be a non-empty array of at most ${GC_DELETE_MAX}`);
	}
	if (!rows.every(isDeleteRow)) throw new GcRequestError('each row needs tier, shard_dur, period_start (integer ms) and key');
	const refused: GcDeleteResult['refused'] = [];
	const ok: GcDeleteRow[] = [];
	for (const r of rows) {
		const slotPrefix = `${prefix}${r.tier}/${r.shard_dur}/`;
		const file = r.key.slice(slotPrefix.length);
		if (!r.key.startsWith(slotPrefix) || !file.endsWith('.parquet') || file.includes('/')) {
			refused.push({ key: r.key, reason: 'key-shape' });
		} else if (cover.has(r.key)) {
			refused.push({ key: r.key, reason: 'in-cover' });
		} else {
			ok.push(r);
		}
	}
	const deleted: string[] = [];
	const missing: string[] = [];
	if (ok.length) {
		const where = 'WHERE pyramid = ? AND tier = ? AND shard_dur = ? AND period_start = ? AND key = ?';
		const sql = dryRun ? `SELECT key FROM pyramid_shards ${where}` : `DELETE FROM pyramid_shards ${where} RETURNING key`;
		const stmt = db.prepare(sql);
		const results = await db.batch<{ key: string }>(ok.map((r) => stmt.bind(pyramid, r.tier, r.shard_dur, r.period_start, r.key)));
		ok.forEach((r, i) => (results[i]?.results?.length ? deleted : missing).push(r.key));
	}
	return { pyramid: pyramid as string, deleted, missing, refused, ...(dryRun ? { dryRun } : {}) };
}

/** The template keys of `pyramid`'s expected min-cover of [genesis, now) —
 *  what the GC's `list_expected_shards` keeps (same ladder and genesis). */
export function gcCoverKeys(pyramid: string, tiers: Tier[], genesis: Date, now: Date): Set<string> {
	const pyr = { tiers, keyTemplate: `${gcPrefix(pyramid)}{tier}/{shard}/{period}.parquet` } as unknown as Pyramid;
	return new Set(listExpectedShards(pyr, { from: genesis, to: now }).map((e) => e.key));
}
