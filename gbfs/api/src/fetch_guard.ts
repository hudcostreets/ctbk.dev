/** Isolate-wide guard on concurrent footer-parsing shard fetches.
 *
 * hyparquet materializes each shard's full parquet footer as a large JS
 * object graph (7-8MB serialized → tens of MB parsed for the big rides
 * shards); a few concurrent parses blow the isolate's 128MB limit
 * (`outcome: exceededMemory`, which kills every in-flight request with a
 * CORS-less 503). Workers forbid resuming one request's I/O from another
 * request's context, so a queuing semaphore is structurally impossible
 * (it 1101s) — instead we LOAD-SHED: beyond the cap, callers get an
 * immediate CORS'd 503 + `Retry-After` and the client retries (TSQ's
 * default retry absorbs this).
 *
 * A row-group index hit (`rg_index.ts`) never parses a footer and bypasses
 * this guard entirely; only footer-path fetches (index misses, and index
 * fills) count.
 */

// 1: even two concurrent parses OOM when both hit the ladder's biggest
// footers (observed: start+end anchors' 1d/1024d shards, 7.9MB footers
// each, killed the end request at cap 2; 12h/512d pairs survived — the
// margin at 2 was razor-thin). Cold requests just parse in sequence;
// once a key is in the row-group index, this path doesn't run for it
// again.
export const FOOTER_FETCH_MAX_INFLIGHT = 1;

/** Objects at most this size read their footer without the slot: a footer can't outgrow its file, and the parses
 *  that OOMed were 7-8MB footers of the big rides shards. The tip tiles of a station's avail chart (sub-day
 *  `avail-v6` tiles, never in the row-group index) are well under it, so a request's few read concurrently instead of
 *  queueing behind each other's footers. */
export const FOOTER_SLOT_EXEMPT_BYTES = 4 * 1024 * 1024;

/** A held slot older than this is presumed leaked and reclaimed. A request
 *  the runtime cancels mid-parse (client disconnect, limits) never resumes,
 *  so its `finally { release() }` never runs; with an isolate-wide count the
 *  slot then stayed taken for the isolate's life, 503ing every footer-path
 *  request routed there (2026-09-27: `smg-v1` station pages, 15s then
 *  "busy"). Legitimate parses take seconds. */
export const FOOTER_SLOT_LEASE_MS = 60_000;

/** Held slots by token → acquire time; a reclaimed token's late release is a no-op. */
const held = new Map<number, number>();
let nextToken = 0;

export function resetFooterSlotsForTest(): void {
	held.clear();
}

export class FetchBusyError extends Error {
	constructor() {
		super('busy: too many concurrent rides fetches');
		this.name = 'FetchBusyError';
	}
}

function takeSlot(): (() => void) | null {
	const now = Date.now();
	for (const [token, at] of held) {
		if (now - at > FOOTER_SLOT_LEASE_MS) {
			console.warn(`fetch_guard: reclaiming footer slot held ${Math.round((now - at) / 1000)}s (leaked by a cancelled request)`);
			held.delete(token);
		}
	}
	if (held.size >= FOOTER_FETCH_MAX_INFLIGHT) return null;
	const token = nextToken++;
	held.set(token, now);
	return () => { held.delete(token); };
}

/** Acquire a footer-fetch slot, poll-waiting up to `timeoutMs` before
 *  throwing `FetchBusyError`. Returns a release fn — call in `finally`.
 *
 *  Polling a timer is safe where a queuing semaphore is not: the waiter
 *  resumes via its OWN request's timer, never via another request's
 *  promise resolution (which Workers kill with a 1101). A cold multi-
 *  segment request whose misses exceed the cap just parses footers in
 *  waves of `FOOTER_FETCH_MAX_INFLIGHT` instead of failing. */
export async function acquireFooterSlot(timeoutMs = 15_000): Promise<() => void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const release = takeSlot();
		if (release) return release;
		if (Date.now() >= deadline) throw new FetchBusyError();
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
}

export function busyResponse(cors: string | null): Response {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		'Retry-After': '2',
	};
	if (cors) headers['Access-Control-Allow-Origin'] = cors;
	return new Response(JSON.stringify({ error: 'busy: too many concurrent rides fetches' }), { status: 503, headers });
}
