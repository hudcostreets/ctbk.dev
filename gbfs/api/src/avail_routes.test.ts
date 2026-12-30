import { describe, expect, it } from 'vitest';
import { AVAIL_ROUTES, availCacheUrl } from './index';

describe('avail routes', () => {
	it('serves the new paths and, until the FE switch is live, the old ones', () => {
		expect([...AVAIL_ROUTES]).toEqual(['/api/avail', '/api/avail/cells', '/api/avail-v3', '/api/avail-v3/cells']);
	});

	it('caches the old paths under the new ones, with the default pyramid resolved', () => {
		const q = '?cells=s%3A5329.03&from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-02T00%3A00%3A00.000Z&bin_budget=24';
		const keys = ['/api/avail', '/api/avail-v3', '/api/avail/cells', '/api/avail-v3/cells']
			.map(path => availCacheUrl(new URL(`https://x${path}${q}`), 'avail-v6').toString());
		expect(keys).toEqual([
			`https://x/api/avail${q}&pyramid=avail-v6`,
			`https://x/api/avail${q}&pyramid=avail-v6`,
			`https://x/api/avail/cells${q}&pyramid=avail-v6`,
			`https://x/api/avail/cells${q}&pyramid=avail-v6`,
		]);
	});

	it('keeps an explicit pyramid', () => {
		expect(availCacheUrl(new URL('https://x/api/avail-v3?pyramid=smg-v1&reducer=hist'), 'avail-v6').toString())
			.toEqual('https://x/api/avail?pyramid=smg-v1&reducer=hist');
	});
});
