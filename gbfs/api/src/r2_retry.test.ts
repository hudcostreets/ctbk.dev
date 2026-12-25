import { EtagConflict, memStorage } from 'pyrmts';
import { describe, expect, it } from 'vitest';
import { retryingStorage } from './r2_retry';

describe('retryingStorage', () => {
	it("passes `getRange`'s If-Match through, so a rewritten object conflicts instead of returning its new bytes", async () => {
		const inner = memStorage();
		await inner.put('k', new Uint8Array([1, 2, 3, 4]));
		const etag = (await inner.head('k'))!.etag!;
		await inner.put('k', new Uint8Array([5, 6, 7, 8]));
		const storage = retryingStorage(inner);
		await expect(storage.getRange('k', 0, 2, { ifMatch: etag })).rejects.toBeInstanceOf(EtagConflict);
		expect([...await storage.getRange('k', 0, 2)]).toEqual([5, 6]);
	});
});
