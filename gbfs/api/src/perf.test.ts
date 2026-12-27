import { describe, expect, it } from 'vitest';
import { binLabel, perfDataPoint, requestColo, spanSeconds } from './perf';

const avail = new URL('https://x/api/avail-v3?cells=8c&from=2025-12-26T00:00:00.000Z&to=2026-12-26T16:00:00.000Z&bin_budget=480');

describe('spanSeconds', () => {
	it('is `to` − `from` in seconds', () => {
		expect(spanSeconds(avail)).toBe(365 * 86400 + 16 * 3600);
	});
	it('is 0 without both bounds', () => {
		expect(spanSeconds(new URL('https://x/api/tl?anchor=start&bin=1d&chunk=2026-11'))).toBe(0);
		expect(spanSeconds(new URL('https://x/api/rides?from=nope&to=2026-12-01T00:00:00Z'))).toBe(0);
	});
});

describe('binLabel', () => {
	it('prefers `bin`, else names `bin_budget`, else empty', () => {
		expect([
			binLabel(new URL('https://x/api/rides?bin=1mo')),
			binLabel(avail),
			binLabel(new URL('https://x/api/rides')),
		]).toEqual(['1mo', 'budget=480', '']);
	});
});

describe('perfDataPoint', () => {
	it('lays out a miss', () => {
		expect(perfDataPoint({ route: '/api/avail-v3/cells', colo: 'EWR', status: 200, cache: 'miss', ms: 8047.26, url: avail, deployEnv: 'prod' })).toEqual({
			blobs: ['/api/avail-v3/cells', 'EWR', '200', 'miss', 'budget=480', '', 'prod'],
			doubles: [8047.3, 31593600],
			indexes: ['/api/avail-v3/cells'],
		});
	});
	it('truncates an error message to 200 chars', () => {
		const p = perfDataPoint({ route: '/api/rides', colo: 'EWR', status: 500, cache: 'error', ms: 15400, url: new URL('https://x/api/rides?bin=1d'), error: 'x'.repeat(300) });
		expect(p.blobs).toEqual(['/api/rides', 'EWR', '500', 'error', '1d', 'x'.repeat(200), '']);
	});
});

describe('requestColo', () => {
	it("reads `request.cf.colo`, else ''", () => {
		const withCf = Object.assign(new Request('https://x/'), { cf: { colo: 'EWR' } });
		expect([requestColo(withCf), requestColo(new Request('https://x/'))]).toEqual(['EWR', '']);
	});
});
