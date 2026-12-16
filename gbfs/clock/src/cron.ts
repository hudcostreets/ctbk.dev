/** Bounds of the five cron fields: minute, hour, day of month, month, day of week (0 and 7 are Sunday). */
const BOUNDS: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** The values one field allows, or `null` for `*`. Takes `*`, `*\/n`, `a`, `a-b`, `a-b/n` and comma lists of those. */
function values(spec: string, [lo, hi]: [number, number]): Set<number> | null {
	if (spec === '*') return null;
	const out = new Set<number>();
	for (const part of spec.split(',')) {
		const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
		if (!m) throw new Error(`bad cron field: ${spec}`);
		const from = m[1] === '*' ? lo : +m[2], to = m[1] === '*' ? hi : m[3] !== undefined ? +m[3] : m[4] ? hi : from;
		const step = m[4] ? +m[4] : 1;
		if (from < lo || to > hi || from > to || step < 1) throw new Error(`bad cron field: ${spec}`);
		for (let v = from; v <= to; v += step) out.add(v);
	}
	return out;
}

/** Whether a five-field cron expression fires at this UTC minute. As in cron, a day matches when day of month
 * or day of week does, if both are restricted. */
export function cronMatches(expr: string, t: Date): boolean {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error(`cron needs 5 fields: ${expr}`);
	const [min, hour, dom, mon, dow] = fields.map((f, i) => values(f, BOUNDS[i]));
	const has = (s: Set<number> | null, v: number) => s === null || s.has(v);
	const wd = t.getUTCDay();
	const domOk = has(dom, t.getUTCDate()), dowOk = has(dow, wd) || (wd === 0 && has(dow, 7));
	const day = dom !== null && dow !== null ? domOk || dowOk : domOk && dowOk;
	return has(min, t.getUTCMinutes()) && has(hour, t.getUTCHours()) && has(mon, t.getUTCMonth() + 1) && day;
}
