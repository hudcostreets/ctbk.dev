/**
 * Dynamic og:image renderer — `/og/s/<slug>.png`.
 *
 * Per-station 1200×630 share cards: station header + a 7-day hourly
 * availability sparkline read live from `/api/avail`. Rendered with satori
 * (HTML/CSS-subset → SVG) + resvg-wasm (SVG → PNG) — the vercel/og
 * stack, both Workers-compatible. Edge-cached 1d by the route wrapper
 * in `index.ts`, so render cost (~200-500 ms incl. the avail read) is
 * paid ~once/day/station-shared.
 *
 * Referenced from per-station HTML stubs' `og:image` meta (build-time
 * generation in www — see task #153 phase 2). Crawlers fetch this URL
 * directly at share time.
 */
// `satori/standalone` + explicit yoga init: the default `satori` entry
// embeds yoga wasm as base64 and compiles it at runtime, which Workers
// forbids ("Wasm code generation disallowed by embedder"). Importing
// the wasm modules through wrangler's CompiledWasm rule gives
// precompiled `WebAssembly.Module`s, which both inits accept.
// `assets/yoga.wasm` is copied from satori's own `satori/yoga.wasm`
// export (version-matched to its yoga-layout dep) — recopy on satori
// bumps.
import satori, { init as initSatori } from 'satori/standalone';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import yogaWasm from './assets/yoga.wasm';
import resvgWasm from './assets/resvg.wasm';
import interSemiBold from './assets/Inter-SemiBold.ttf';
import { serveAvail } from './avail_geo';
import { RIDES, serveRides } from './rides';
import { stationLucKey } from './serve_config';

// Both wasm modules must init exactly once per isolate.
let _wasmReady: Promise<void> | null = null;
function wasmReady(): Promise<void> {
	if (_wasmReady === null) {
		_wasmReady = (async () => {
			await initSatori(yogaWasm as unknown as WebAssembly.Module);
			await initWasm(resvgWasm as unknown as WebAssembly.Module);
		})();
	}
	return _wasmReady;
}

/** Shared rasterizer for bounded SVG health cards and share previews. */
export async function rasterizeSvg(svg: string): Promise<Uint8Array> {
	await wasmReady();
	return new Resvg(svg, {
		font: { fontBuffers: [new Uint8Array(interSemiBold as unknown as ArrayBuffer)], defaultFontFamily: 'Inter' },
	}).render().asPng();
}

// ─── Station + LUC lookups ──────────────────────────────────────────

interface StationRow {
	short_name: string;
	gbfs_station_id: string;
	name: string;
	capacity: number | null;
	station_type: string | null;
	first_seen: string | null;
	slug: string | null;
}

async function stationBySlug(db: D1Database, slug: string): Promise<StationRow | null> {
	for (const col of ['slug', 'short_name', 'gbfs_station_id'] as const) {
		const row = await db.prepare(`SELECT * FROM stations WHERE ${col} = ?`)
			.bind(slug).first<StationRow>();
		if (row) return row;
	}
	return db.prepare(
		`SELECT s.* FROM station_slug_aliases a JOIN stations s ON s.short_name = a.short_name WHERE a.alias = ?`
	).bind(slug).first<StationRow>();
}

/** Station-LUC denorm — the registry the rides/avail serve path reads
 *  (`serve_config.ts`; was a stale `gbfs/station-luc.json` copy, last
 *  written 2026-09-11). Cached per isolate per key — ~2.5k entries. */
interface LucEntry { lat: number; lng: number; cell: string }
interface LucFile {
	by_short_name: Record<string, LucEntry>;
}
let _luc: { key: string; file: LucFile } | null = null;
async function lucEntryFor(r2: R2Bucket, shortName: string): Promise<LucEntry | null> {
	const key = stationLucKey();
	if (_luc?.key !== key) {
		const obj = await r2.get(key);
		if (!obj) return null;
		_luc = { key, file: await obj.json<LucFile>() };
	}
	return _luc.file.by_short_name[shortName] ?? null;
}

// ─── Monthly trips (`rides` pyramid, per-station LUC cell) ───────────

/** Same data path as the FE's `useStationTrips`: an internal
 *  `/api/rides?anchor=start&cells=<LUC cell>` monthly query against the
 *  `rides` pyramid, reusing the full serving path (`serveRides`) for one
 *  code path to trust. The share card only shows start-side monthly totals,
 *  so a single anchor + a `count`-summing reducer suffice (no `end` query,
 *  no gender/user-type/bike-type breakdown). Supersedes the retired
 *  per-station `ymdgtb` JSON + `ymdgtb-index.json` md5 path. */
const RIDES_FROM = '2013-06-01T00:00:00Z';
const RIDES_BIN_BUDGET = 200;

interface TripsSummary {
	/** (ym, rides) pairs, chronological — start-side counts. */
	months: Array<[string, number]>;
	total: number;
	lastYm: string;
	lastCount: number;
}

async function tripsSummary(r2: R2Bucket, db: D1Database, entry: LucEntry): Promise<TripsSummary | null> {
	// `to` quantized to next-month-start (matches the FE) so the internal
	// request URL is stable month-to-month rather than per-ms.
	const now = new Date();
	const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
	// bbox is a required coarse filter; a small box around the station
	// suffices (the `cells=` predicate does the real work).
	const bbox = [entry.lat - 0.02, entry.lng - 0.02, entry.lat + 0.02, entry.lng + 0.02].join(',');
	const url = `https://internal/api/rides?anchor=start&cells=${encodeURIComponent(entry.cell)}` +
		`&bbox=${bbox}&from=${RIDES_FROM}&to=${to}&bin_budget=${RIDES_BIN_BUDGET}`;
	const resp = await serveRides(RIDES, r2, db, new Request(url), '*', false);
	if (!resp.ok) return null;
	const data = await resp.json() as { records: Array<{ dt: number; count: number }> };
	const byYm = new Map<string, number>();
	for (const row of data.records ?? []) {
		const d = new Date(row.dt);
		const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
		byYm.set(ym, (byYm.get(ym) ?? 0) + row.count);
	}
	if (byYm.size === 0) return null;
	const months = [...byYm.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
	const total = months.reduce((a, [, n]) => a + n, 0);
	const [lastYm, lastCount] = months[months.length - 1]!;
	return { months, total, lastYm, lastCount };
}

// ─── 30d availability summary (single hist-reducer query) ──────────

interface AvailSummary { avgBikes: number; pctEmpty: number }

/** Merge one 30d `reducer=hist` query's per-bin histograms → mean bikes
 *  + fraction of observed minutes at 0 bikes. Month-scale stats suit a
 *  share card that group chats will display statically for days —
 *  unlike a "latest" point value with a ~1min real TTL. */
async function availSummary(
	r2: R2Bucket,
	db: D1Database,
	cell: string,
): Promise<AvailSummary | null> {
	const to = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000);
	const from = new Date(to.getTime() - 30 * 86_400_000);
	const url = `https://internal/api/avail?cells=${cell}` +
		`&from=${from.toISOString()}&to=${to.toISOString()}&bin_budget=5&reducer=hist`;
	const resp = await serveAvail(r2, db, new Request(url), '*');
	if (!resp.ok) return null;
	const data = await resp.json() as { records: Array<Record<string, unknown>> };
	const merged = new Map<number, number>();
	for (const r of data.records ?? []) {
		const raw = r.bikes;
		const h = typeof raw === 'string' ? JSON.parse(raw) : raw;
		if (!h || typeof h !== 'object') continue;
		for (const [k, v] of Object.entries(h as Record<string, number>)) {
			merged.set(Number(k), (merged.get(Number(k)) ?? 0) + v);
		}
	}
	let total = 0, sum = 0;
	for (const [value, n] of merged) { total += n; sum += value * n; }
	if (total === 0) return null;
	return { avgBikes: sum / total, pctEmpty: (merged.get(0) ?? 0) / total };
}

// ─── Availability series (via the `/api/avail` route, hourly, 7d) ──

interface SparkPoint { bikes: number | null; docks: number | null }

async function availSeries(
	r2: R2Bucket,
	db: D1Database,
	cell: string,
): Promise<{ points: SparkPoint[]; from: Date; to: Date } | null> {
	const to = new Date(Math.floor(Date.now() / 3600_000) * 3600_000);
	const from = new Date(to.getTime() - 7 * 86400_000);
	// Reuse the full `/api/avail` serving path (inventory planner, LUC cell
	// query) by synthesizing an internal request — one code path to trust.
	const url = `https://internal/api/avail?cells=${cell}` +
		`&from=${from.toISOString()}&to=${to.toISOString()}&bin_budget=168&reducer=mean`;
	const resp = await serveAvail(r2, db, new Request(url), '*');
	if (!resp.ok) return null;
	const data = await resp.json() as { records: Array<Record<string, number>> };
	if (!data.records?.length) return null;
	const points = data.records.map((r) => ({
		bikes: typeof r.bikes === 'number' ? r.bikes : null,
		docks: typeof r.docks === 'number' ? r.docks : null,
	}));
	return { points, from, to };
}

// ─── Card layout (satori element tree, no JSX) ──────────────────────

type El = { type: string; props: Record<string, unknown> };
const el = (type: string, style: Record<string, unknown>, children?: unknown): El =>
	({ type, props: { style, ...(children !== undefined ? { children } : {}) } });

const BG = '#16181d';
const FG = '#e8eaed';
const DIM = '#9aa0a6';
const BIKES = '#3b82f6';   // matches the chart's classic-bikes blue
const ACCENT = '#4ade80';

const MONTH_ABBR = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
	'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtYm = (ym: string) => `${MONTH_ABBR[parseInt(ym.slice(4), 10)]} '${ym.slice(2, 4)}`;
const fmtN = (n: number) =>
	n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n.toLocaleString('en-US');

function statRow(label: string, value: string, color = FG): El {
	return el('div', { display: 'flex', flexDirection: 'column', flexGrow: 1 }, [
		el('div', { fontSize: 38, fontWeight: 600, color }, value),
		el('div', { fontSize: 20, color: DIM, marginTop: 2 }, label),
	]);
}

function card(
	station: StationRow,
	series: { points: SparkPoint[]; from: Date; to: Date } | null,
	trips: TripsSummary | null,
	summary: AvailSummary | null,
): El {
	const meta: string[] = [`#${station.short_name}`];
	if (station.capacity) meta.push(`${station.capacity} docks`);
	if (station.station_type) meta.push(station.station_type);
	if (station.first_seen) meta.push(`since ${station.first_seen.slice(0, 4)}`);

	const children: El[] = [
		el('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }, [
			el('div', { display: 'flex', flexDirection: 'column', maxWidth: 890 }, [
				el('div', { fontSize: 50, fontWeight: 600, color: FG, lineHeight: 1.1 }, station.name),
				el('div', { fontSize: 23, color: DIM, marginTop: 8 }, meta.join(' · ')),
			]),
			el('div', { fontSize: 32, color: ACCENT, fontWeight: 600 }, 'ctbk.dev'),
		]),
	];

	// Stats band: month-scale summaries — stable enough for a share card
	// that group chats will display statically for days (vs a "latest"
	// point value with a ~1min real TTL).
	const stats: El[] = [];
	if (summary) {
		stats.push(statRow('avg bikes available, last 30d', String(Math.round(summary.avgBikes)), BIKES));
		stats.push(statRow('of the time no bikes, last 30d', `${(100 * summary.pctEmpty).toFixed(0)}%`, '#e0a252'));
	}
	if (trips) {
		stats.push(statRow('rides, all-time', fmtN(trips.total), ACCENT));
		stats.push(statRow(`rides in ${fmtYm(trips.lastYm)}`, fmtN(trips.lastCount)));
	}
	if (stats.length) {
		children.push(el('div', {
			display: 'flex', marginTop: 24, paddingTop: 22,
			borderTop: '2px solid #2a2e36',
		}, stats));
	}

	// 7d availability sparkline, full width.
	if (series && series.points.length > 1) {
		const SPARK_H = 140;
		const max = Math.max(1, ...series.points.map((p) => p.bikes ?? 0));
		const bars = series.points.map((p) => {
			const h = p.bikes === null ? 0 : Math.max(2, Math.round((p.bikes / max) * SPARK_H));
			return el('div', { flexGrow: 1, height: h, background: p.bikes === null ? '#333' : BIKES, marginRight: 1 });
		});
		children.push(
			el('div', { display: 'flex', flexDirection: 'column', marginTop: 22 }, [
				el('div', {
					display: 'flex', alignItems: 'flex-end', height: SPARK_H,
					background: '#1e2127', borderRadius: 8, padding: 8,
				}, bars),
				el('div', { fontSize: 19, color: DIM, marginTop: 6 },
					'bikes available — last 7 days, hourly mean'),
			]),
		);
	}

	// Bottom band: whole-history monthly rides.
	if (trips && trips.months.length > 1) {
		const TRIPS_H = 80;
		const maxM = Math.max(1, ...trips.months.map(([, n]) => n));
		const bars = trips.months.map(([, n]) =>
			el('div', {
				flexGrow: 1,
				height: Math.max(2, Math.round((n / maxM) * TRIPS_H)),
				background: ACCENT, opacity: 0.85, marginRight: 1,
			}));
		children.push(
			el('div', { display: 'flex', flexDirection: 'column', marginTop: 20 }, [
				el('div', { display: 'flex', alignItems: 'flex-end', height: TRIPS_H }, bars),
				el('div', { display: 'flex', justifyContent: 'space-between', marginTop: 6 }, [
					el('div', { fontSize: 19, color: DIM },
						`rides per month, ${fmtYm(trips.months[0]![0])} → ${fmtYm(trips.lastYm)}`),
					el('div', { fontSize: 19, color: DIM }, `peak ${fmtN(maxM)}/mo`),
				]),
			]),
		);
	}

	return el('div', {
		width: 1200, height: 630, display: 'flex', flexDirection: 'column',
		background: BG, padding: 44, fontFamily: 'Inter',
	}, children);
}

// ─── Entry point ────────────────────────────────────────────────────

export async function serveStationOg(
	r2: R2Bucket,
	db: D1Database,
	slug: string,
): Promise<Response> {
	const station = await stationBySlug(db, slug);
	if (!station) return new Response(`station not found: ${slug}\n`, { status: 404 });

	const luc = await lucEntryFor(r2, station.short_name);
	const cell = luc?.cell ?? null;
	// Both panels are decoration — render the card without either rather
	// than failing the share preview.
	const [series, trips, summary] = await Promise.all([
		cell ? availSeries(r2, db, cell).catch(() => null) : Promise.resolve(null),
		luc ? tripsSummary(r2, db, luc).catch(() => null) : Promise.resolve(null),
		cell ? availSummary(r2, db, cell).catch(() => null) : Promise.resolve(null),
	]);

	await wasmReady();
	const svg = await satori(card(station, series, trips, summary) as never, {
		width: 1200,
		height: 630,
		fonts: [{
			name: 'Inter',
			data: interSemiBold as unknown as ArrayBuffer,
			weight: 600,
			style: 'normal',
		}],
	});
	const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng();
	return new Response(png as unknown as BodyInit, {
		headers: { 'Content-Type': 'image/png' },
	});
}
