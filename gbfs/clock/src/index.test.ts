import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cronMatches } from './cron';
import { dispatch, due, failureMessage, tick, type Env } from './index';
import { SCHEDULES } from './schedules';

const WORKFLOWS = new URL('../../../.github/workflows/', import.meta.url);
const at = (iso: string) => new Date(iso);

describe('cronMatches', () => {
	it.each([
		['15 0 * * *', '2026-12-16T00:15:00Z', true],
		['15 0 * * *', '2026-12-16T00:16:00Z', false],
		['15 0 * * *', '2026-12-16T01:15:00Z', false],
		['23 * * * *', '2026-12-16T17:23:00Z', true],
		['0 12 20 * *', '2026-12-20T12:00:00Z', true],
		['0 12 20 * *', '2026-12-21T12:00:00Z', false],
		['*/15 * * * *', '2026-12-16T03:45:00Z', true],
		['*/15 * * * *', '2026-12-16T03:50:00Z', false],
		['0 9-17/4 * * *', '2026-12-16T13:00:00Z', true],
		['0 9-17/4 * * *', '2026-12-16T15:00:00Z', false],
		['0 0 * * 7', '2026-12-13T00:00:00Z', true],  // Sunday, as 7
		['0 0 * * 1,3', '2026-12-16T00:00:00Z', true],  // Wednesday
		['0 0 1 * 1', '2026-12-14T00:00:00Z', true],  // a Monday, not the 1st: day of month OR day of week
		['0 0 1 * 1', '2026-12-15T00:00:00Z', false],
	])('%s at %s → %s', (expr, iso, want) => {
		expect(cronMatches(expr, at(iso))).toBe(want);
	});
	it('rejects malformed expressions', () => {
		expect(() => cronMatches('15 0 * *', at('2026-12-16T00:15:00Z'))).toThrow('cron needs 5 fields: 15 0 * *');
		expect(() => cronMatches('61 * * * *', at('2026-12-16T00:15:00Z'))).toThrow('bad cron field: 61');
	});
});

describe('SCHEDULES', () => {
	it("matches every workflow file's `schedule:` crons, and each can be dispatched", () => {
		const found: Record<string, string[]> = {};
		for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml')).sort()) {
			const text = readFileSync(new URL(file, WORKFLOWS), 'utf8');
			const crons = [...text.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
			if (!crons.length) continue;
			found[file] = crons;
			expect([file, /^\s{2}workflow_dispatch:/m.test(text)]).toEqual([file, true]);
		}
		expect(found).toEqual(SCHEDULES);
	});
	it('due: the workflows whose crons fire at a minute', () => {
		expect(due(at('2026-12-16T00:15:00Z'))).toEqual(['gbfs-compact.yml']);
		expect(due(at('2026-12-16T00:23:00Z'))).toEqual(['health-watchdog.yml']);
		expect(due(at('2026-12-16T09:00:00Z'))).toEqual(['tripdata.yml']);
		expect(due(at('2026-12-20T12:00:00Z'))).toEqual(['ci.yml']);
		expect(due(at('2026-12-16T00:16:00Z'))).toEqual([]);
	});
});

interface Call { url: string; auth: string | null; body: unknown }

/** A `fetch` that records each request and answers GitHub with `ghStatus` and Slack with `ok: true`. */
function fakeFetch(ghStatus: number, ghBody: unknown = {}) {
	const calls: Call[] = [];
	const fn = (async (url: string, init: RequestInit) => {
		const headers = init.headers as Record<string, string>;
		calls.push({ url, auth: headers.Authorization ?? null, body: JSON.parse(init.body as string) });
		if (url.startsWith('https://slack.com/')) return Response.json({ ok: true });
		return ghStatus === 204 ? new Response(null, { status: 204 }) : Response.json(ghBody, { status: ghStatus });
	}) as typeof fetch;
	return { calls, fn };
}

const ENV: Env = { GH_DISPATCH_TOKEN: 'gh-test', SLACK_BOT_TOKEN: 'slack-test', REPO: 'hudcostreets/ctbk.dev', SLACK_CHANNEL: 'C123' };

describe('dispatch / tick', () => {
	it('starts each due workflow on main, and posts nothing', async () => {
		const { calls, fn } = fakeFetch(204);
		expect(await tick(ENV, at('2026-12-16T00:15:00Z'), fn)).toEqual(['gbfs-compact.yml: started']);
		expect(calls).toEqual([{
			url: 'https://api.github.com/repos/hudcostreets/ctbk.dev/actions/workflows/gbfs-compact.yml/dispatches',
			auth: 'Bearer gh-test',
			body: { ref: 'main' },
		}]);
	});
	it('nothing due, no calls', async () => {
		const { calls, fn } = fakeFetch(204);
		expect(await tick(ENV, at('2026-12-16T00:16:00Z'), fn)).toEqual([]);
		expect(calls).toEqual([]);
	});
	it("a refused dispatch is posted to Slack as its status, with GitHub's message", async () => {
		const { calls, fn } = fakeFetch(401, { message: 'Bad credentials' });
		expect(await dispatch('hudcostreets/ctbk.dev', 'tripdata.yml', 'gh-test', fn)).toBe('HTTP 401: Bad credentials');
		expect(await tick(ENV, at('2026-12-16T09:00:00Z'), fn)).toEqual(['tripdata.yml: HTTP 401: Bad credentials']);
		expect(calls.slice(-1)).toEqual([{
			url: 'https://slack.com/api/chat.postMessage',
			auth: 'Bearer slack-test',
			body: failureMessage('C123', 'tripdata.yml', 'HTTP 401: Bad credentials'),
		}]);
		expect(failureMessage('C123', 'tripdata.yml', 'HTTP 401: Bad credentials')).toEqual({
			channel: 'C123',
			text: ":x: *ctbk-clock couldn't start tripdata.yml* — HTTP 401: Bad credentials. GitHub's own schedule still starts it, late. If the token expired or was revoked, make a new fine-grained PAT (Actions read/write on this repo) and `wrangler secret put GH_DISPATCH_TOKEN` in `gbfs/clock`.",
			icon_emoji: ':x:',
			username: "ctbk-clock couldn't start tripdata.yml",
			blocks: [{ type: 'section', text: { type: 'mrkdwn', text: "HTTP 401: Bad credentials. GitHub's own schedule still starts it, late. If the token expired or was revoked, make a new fine-grained PAT (Actions read/write on this repo) and `wrangler secret put GH_DISPATCH_TOKEN` in `gbfs/clock`." } }],
			unfurl_links: false,
		});
	});
	it('without a token, posts that instead of calling GitHub', async () => {
		const { calls, fn } = fakeFetch(204);
		expect(await tick({ ...ENV, GH_DISPATCH_TOKEN: undefined }, at('2026-12-16T10:23:00Z'), fn)).toEqual(['health-watchdog.yml: no `GH_DISPATCH_TOKEN` secret']);
		expect(calls.map((c) => c.url)).toEqual(['https://slack.com/api/chat.postMessage']);
	});
	it('without either token, only logs', async () => {
		const { calls, fn } = fakeFetch(204);
		expect(await tick({ ...ENV, GH_DISPATCH_TOKEN: undefined, SLACK_BOT_TOKEN: undefined }, at('2026-12-16T10:23:00Z'), fn)).toEqual([
			'health-watchdog.yml: no `GH_DISPATCH_TOKEN` secret',
			'no `SLACK_BOT_TOKEN` secret: failure not posted',
		]);
		expect(calls).toEqual([]);
	});
});
