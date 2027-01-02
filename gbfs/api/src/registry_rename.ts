/** Renaming a pyramid in place (`specs/deversion-clean-slate.md`): its R2 shards are copied to the new prefix
 *  first (`ctbk gbfs r2 cp -r`), then `rekey` moves each shard's registry row and row-group index rows onto the new
 *  name and key, a batch of shards per call (`ctbk gbfs d1 rename`). Moving a row is one UPDATE per row, about half
 *  what re-indexing the copies and pruning the old keys' rows would write.
 *
 *  Until every batch has run, a pyramid's rows sit under both names, so the readers that list a pyramid's shards
 *  (serving, the tip query, the reconcile cron) read the union of `registryNames(name)`. */
import type { ListShardsFilter, RecordedShard, RecordShardInput, ShardIndex } from 'pyrmts';

export type RegistryAliases = Readonly<Record<string, readonly string[]>>;

/** Registry names a pyramid's rows may still carry mid-rename, by its new name (`{ b: ['a'] }` while `a`'s rows move
 *  to `b`). Empty outside a rename. */
export const REGISTRY_ALIASES: RegistryAliases = {};

/** Every registry name `name`'s rows may be under: itself first, then any name it's being renamed from. */
export const registryNames = (name: string, aliases: RegistryAliases = REGISTRY_ALIASES): string[] => [name, ...(aliases[name] ?? [])];

/** A `ShardIndex` that lists a pyramid's shards under all of its `registryNames`. A slot listed under more than one
 *  (possible only while a batch commits mid-request) comes from the first, i.e. the new name. */
export class AliasedShardIndex implements ShardIndex {
	constructor(private readonly inner: ShardIndex, private readonly aliases: RegistryAliases = REGISTRY_ALIASES) {}

	async getWatermarks(pyramidName: string): Promise<Map<string, Date>> {
		const names = registryNames(pyramidName, this.aliases);
		if (names.length === 1) return this.inner.getWatermarks(pyramidName);
		const out = new Map<string, Date>();
		for (const marks of await Promise.all(names.map((n) => this.inner.getWatermarks(n)))) {
			for (const [k, t] of marks) {
				const prev = out.get(k);
				if (prev === undefined || t > prev) out.set(k, t);
			}
		}
		return out;
	}

	recordShard(input: RecordShardInput): Promise<void> {
		return this.inner.recordShard(input);
	}

	async listShards(pyramidName: string, filter?: ListShardsFilter): Promise<RecordedShard[]> {
		const names = registryNames(pyramidName, this.aliases);
		if (names.length === 1) return this.inner.listShards(pyramidName, filter);
		const seen = new Set<string>();
		const out: RecordedShard[] = [];
		for (const rows of await Promise.all(names.map((n) => this.inner.listShards(n, filter)))) {
			for (const s of rows) {
				const slot = `${s.tier}|${String(s.shardDur)}|${s.periodStart.getTime()}`;
				if (seen.has(slot)) continue;
				seen.add(slot);
				out.push(s);
			}
		}
		return out;
	}
}

/** One shard to move: its registered key, the key of its copy, and the etag both share (the copy is server-side, so
 *  it keeps the source's). Index rows filled from another etag describe an older object, so they stay behind, for
 *  `rgi_prune` to drop with the old key. */
export interface RekeyMove {
	from: string;
	to: string;
	etag: string;
}

export interface RekeyRequest {
	from_pyramid: string;
	to_pyramid: string;
	moves: RekeyMove[];
	dry_run?: boolean;
}

/** Rows moved (or, in a dry run, that would move) per table. */
export interface RekeyRows {
	pyramid_shards: number;
	pyramid_rg_files: number;
	pyramid_row_groups: number;
	pyramid_rg_fences: number;
}

export interface RekeyResult {
	rows: RekeyRows;
	/** Per move, in order: rows (that would be) moved, by table. */
	perMove: RekeyRows[];
	/** `from` keys with no `pyramid_shards` row under `from_pyramid` (already moved, or never registered). */
	unregistered: string[];
	/** D1's own counts, summed over the batch (0 in a dry run, which only reads). */
	rowsWritten: number;
	rowsRead: number;
	dryRun?: true;
}

export class RekeyRequestError extends Error {}

/** Statements per move; D1 caps a Worker invocation at 1,000 queries. */
const MAX_MOVES = 200;

interface RekeyDb {
	prepare(sql: string): { bind(...args: unknown[]): unknown };
	batch(stmts: unknown[]): Promise<{ results?: unknown[]; meta?: { changes?: number; rows_written?: number; rows_read?: number } }[]>;
}

// `?1` from key, `?2` to key, `?3` etag; the shard row also takes `?4` to pyramid, `?5` from pyramid. Row groups
// first: their etag check reads the file row, which the third statement moves.
const INDEXED = "EXISTS (SELECT 1 FROM pyramid_rg_files f WHERE f.scope = '' AND f.key = ?1 AND f.etag = ?3)";
const MOVES: [keyof RekeyRows, string, string][] = [
	['pyramid_row_groups',
		`UPDATE OR REPLACE pyramid_row_groups SET key = ?2 WHERE scope = '' AND key = ?1 AND ${INDEXED}`,
		`SELECT COUNT(*) AS n FROM pyramid_row_groups WHERE scope = '' AND key = ?1 AND ${INDEXED}`],
	['pyramid_rg_fences',
		"UPDATE OR REPLACE pyramid_rg_fences SET key = ?2 WHERE scope = '' AND key = ?1 AND etag = ?3",
		"SELECT COUNT(*) AS n FROM pyramid_rg_fences WHERE scope = '' AND key = ?1 AND etag = ?3"],
	['pyramid_rg_files',
		"UPDATE OR REPLACE pyramid_rg_files SET key = ?2 WHERE scope = '' AND key = ?1 AND etag = ?3",
		"SELECT COUNT(*) AS n FROM pyramid_rg_files WHERE scope = '' AND key = ?1 AND etag = ?3"],
	['pyramid_shards',
		'UPDATE OR REPLACE pyramid_shards SET pyramid = ?4, key = ?2 WHERE pyramid = ?5 AND key = ?1',
		'SELECT COUNT(*) AS n FROM pyramid_shards WHERE pyramid = ?5 AND key = ?1'],
];

/** Keys the row-group index holds under `prefix` (e.g. `smg/`): a rename moves these as well as the registered
 *  ones, since the fill indexes an open period's shards before reconcile registers them (once the period ends).
 *  A range scan on the primary key. */
export async function indexedKeys(
	db: { prepare(sql: string): { bind(...args: unknown[]): { all<T>(): Promise<{ results?: T[] }> } } },
	prefix: string,
): Promise<string[]> {
	if (typeof prefix !== 'string' || !prefix.endsWith('/')) throw new RekeyRequestError(`prefix must end in '/', got ${JSON.stringify(prefix)}`);
	const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
	const { results } = await db.prepare("SELECT key FROM pyramid_rg_files WHERE scope = '' AND key >= ?1 AND key < ?2 ORDER BY key")
		.bind(prefix, end).all<{ key: string }>();
	return (results ?? []).map((r) => r.key);
}

const zeroRows = (): RekeyRows => ({ pyramid_shards: 0, pyramid_rg_files: 0, pyramid_row_groups: 0, pyramid_rg_fences: 0 });

/** Move `moves`' registry and index rows from `from_pyramid` to `to_pyramid`, in one D1 batch (one transaction), so
 *  each shard is served from its old key or its new one, never half of each. Rerunnable: rows already moved match
 *  nothing. A dry run counts the rows instead, writing nothing. */
export async function rekeyShards(db: RekeyDb, req: RekeyRequest): Promise<RekeyResult> {
	const { from_pyramid: fromPyramid, to_pyramid: toPyramid, moves, dry_run: dryRun } = req;
	if (typeof fromPyramid !== 'string' || !fromPyramid || typeof toPyramid !== 'string' || !toPyramid) {
		throw new RekeyRequestError('from_pyramid and to_pyramid required');
	}
	if (fromPyramid === toPyramid) throw new RekeyRequestError('from_pyramid and to_pyramid must differ');
	if (!Array.isArray(moves) || !moves.length) throw new RekeyRequestError('moves required');
	if (moves.length > MAX_MOVES) throw new RekeyRequestError(`at most ${MAX_MOVES} moves per call, got ${moves.length}`);
	for (const m of moves) {
		if (!m || typeof m.from !== 'string' || typeof m.to !== 'string' || typeof m.etag !== 'string' || !m.from || !m.to || !m.etag || m.from === m.to) {
			throw new RekeyRequestError(`bad move ${JSON.stringify(m)}`);
		}
	}
	const stmts = moves.flatMap((m) => MOVES.map(([, write, count]) => db.prepare(dryRun ? count : write)
		.bind(m.from, m.to, m.etag, ...(write.includes('?5') ? [toPyramid, fromPyramid] : []))));
	const results = await db.batch(stmts);
	const out: RekeyResult = { rows: zeroRows(), perMove: [], unregistered: [], rowsWritten: 0, rowsRead: 0, ...(dryRun ? { dryRun: true as const } : {}) };
	moves.forEach((m, i) => {
		const rows = zeroRows();
		MOVES.forEach(([table], j) => {
			const r = results[i * MOVES.length + j]!;
			rows[table] = dryRun ? Number((r.results?.[0] as { n?: number } | undefined)?.n ?? 0) : Number(r.meta?.changes ?? 0);
			out.rows[table] += rows[table];
			out.rowsWritten += Number(r.meta?.rows_written ?? 0);
			out.rowsRead += Number(r.meta?.rows_read ?? 0);
		});
		if (!rows.pyramid_shards) out.unregistered.push(m.from);
		out.perMove.push(rows);
	});
	return out;
}
