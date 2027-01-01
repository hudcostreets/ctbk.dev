import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cronMatches } from './cron';
import { dispatch, due, failureMessage, failureText, startedText, tick, type Env } from './index';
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
interface Msg { ts: string; thread_ts?: string; text: string; blocks?: { text: { text: string } }[]; metadata?: { event_type: string; event_payload: Record<string, unknown> } }

/** A `fetch` that answers GitHub with `ghStatus`, and plays #ctbk-bot: top-level posts (oldest first) and thread
 * replies, with `conversations.history` newest first. `historyError` makes that read fail. */
function fakeFetch(ghStatus: number, ghBody: unknown = {}, historyError?: string) {
	const calls: Call[] = [];
	const top: Msg[] = [];
	const replies: Record<string, Msg[]> = {};
	let seq = 0;
	const fn = (async (url: string, init: RequestInit = {}) => {
		const headers = (init.headers ?? {}) as Record<string, string>;
		const body = init.body ? JSON.parse(init.body as string) : null;
		calls.push({ url: url.split('?')[0], auth: headers.Authorization ?? null, body });
		if (!url.startsWith('https://slack.com/')) {
			return ghStatus === 204 ? new Response(null, { status: 204 }) : Response.json(ghBody, { status: ghStatus });
		}
		switch (new URL(url).pathname.split('/').pop()) {
			case 'auth.test':
				return Response.json({ ok: true, bot_id: 'B1' });
			case 'conversations.history':
				return Response.json(historyError ? { ok: false, error: historyError } : { ok: true, messages: [...top].reverse().map((m) => ({ ...m, bot_id: 'B1' })) });
			case 'chat.postMessage': {
				const m = { ...body, ts: `${++seq}.0` } as Msg;
				(m.thread_ts ? (replies[m.thread_ts] ??= []) : top).push(m);
				return Response.json({ ok: true, ts: m.ts });
			}
			case 'chat.update':
				Object.assign(top.find((m) => m.ts === body.ts)!, { text: body.text, blocks: body.blocks, metadata: body.metadata });
				return Response.json({ ok: true });
		}
		throw new Error(`unexpected ${url}`);
	}) as typeof fetch;
	return { calls, fn, top, replies };
}

/** What the channel shows for a message. */
const shown = (m: Msg) => m.blocks?.[0].text.text;
const state = (m: Msg) => m.metadata?.event_payload;

const ENV: Env = { GH_DISPATCH_TOKEN: 'gh-test', SLACK_BOT_TOKEN: 'slack-test', REPO: 'hudcostreets/ctbk.dev', SLACK_CHANNEL: 'C123' };
const DISPATCH = 'https://api.github.com/repos/hudcostreets/ctbk.dev/actions/workflows/tripdata.yml/dispatches';
const LOOKUP = ['https://slack.com/api/auth.test', 'https://slack.com/api/conversations.history'];
const REFUSED = 'HTTP 401: Bad credentials';
const FIX = "GitHub's own schedule still starts it, late. If the token expired or was revoked, make a new fine-grained PAT (Actions read/write on this repo) and `wrangler secret put GH_DISPATCH_TOKEN` in `gbfs/clock`.";

describe('dispatch / tick', () => {
	it('starts each due workflow on main, and posts nothing when no failure is open', async () => {
		const { calls, fn, top, replies } = fakeFetch(204);
		expect(await tick(ENV, at('2026-12-16T00:15:00Z'), fn)).toEqual(['gbfs-compact.yml: started']);
		expect(calls[0]).toEqual({
			url: 'https://api.github.com/repos/hudcostreets/ctbk.dev/actions/workflows/gbfs-compact.yml/dispatches',
			auth: 'Bearer gh-test',
			body: { ref: 'main' },
		});
		expect(calls.map((c) => c.url)).toEqual([calls[0].url, ...LOOKUP]);
		expect([top, replies]).toEqual([[], {}]);
	});
	it('nothing due, no calls', async () => {
		const { calls, fn } = fakeFetch(204);
		expect(await tick(ENV, at('2026-12-16T00:16:00Z'), fn)).toEqual([]);
		expect(calls).toEqual([]);
	});
	it("a refused dispatch is posted as its status, with GitHub's message, and opens a streak", async () => {
		const { calls, fn, top } = fakeFetch(401, { message: 'Bad credentials' });
		expect(await dispatch('hudcostreets/ctbk.dev', 'tripdata.yml', 'gh-test', fn)).toBe(REFUSED);
		expect(await tick(ENV, at('2026-12-16T09:00:00Z'), fn)).toEqual([`tripdata.yml: ${REFUSED}`, 'Slack: failure posted']);
		expect(calls.map((c) => c.url)).toEqual([DISPATCH, DISPATCH, ...LOOKUP, 'https://slack.com/api/chat.postMessage']);
		expect(calls.at(-1)).toEqual({
			url: 'https://slack.com/api/chat.postMessage',
			auth: 'Bearer slack-test',
			body: {
				...failureMessage('C123', 'tripdata.yml', REFUSED),
				metadata: { event_type: 'ctbk_notice', event_payload: top[0].metadata!.event_payload },
			},
		});
		expect(failureMessage('C123', 'tripdata.yml', REFUSED)).toEqual({
			channel: 'C123',
			text: `:x: *ctbk-clock couldn't start tripdata.yml* — ${REFUSED}. ${FIX}`,
			icon_emoji: ':x:',
			username: "ctbk-clock couldn't start tripdata.yml",
			blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${REFUSED}. ${FIX}` } }],
			unfurl_links: false,
		});
		expect(state(top[0])).toEqual({
			key: 'ctbk-clock/tripdata.yml', status: 'fail', n: 1, open: true,
			text: failureText('tripdata.yml', REFUSED), latest: '2026-12-16 09:00 UTC',
		});
	});
	it('a repeat failure replies in the thread and counts; the next start closes it there', async () => {
		const gh = { status: 401 };
		const slack = fakeFetch(401, { message: 'Bad credentials' });
		const fn = (async (url: string, init?: RequestInit) => {
			if (!url.startsWith('https://slack.com/') && gh.status === 204) {
				slack.calls.push({ url, auth: null, body: null });
				return new Response(null, { status: 204 });
			}
			return slack.fn(url, init);
		}) as typeof fetch;
		const { top, replies } = slack;
		await tick(ENV, at('2026-12-16T09:00:00Z'), fn);
		expect(await tick(ENV, at('2026-12-17T09:00:00Z'), fn)).toEqual([`tripdata.yml: ${REFUSED}`, 'Slack: failure 2 in a row']);
		expect([top.length, shown(top[0])]).toEqual([1, `${REFUSED}. ${FIX}\n_2 in a row · latest 2026-12-17 09:00 UTC_`]);
		gh.status = 204;
		expect(await tick(ENV, at('2026-12-16T10:23:00Z'), fn)).toEqual(['health-watchdog.yml: started']);
		expect(await tick(ENV, at('2026-12-18T09:00:00Z'), fn)).toEqual(['tripdata.yml: started', 'Slack: recovered']);
		expect(await tick(ENV, at('2026-12-19T09:00:00Z'), fn)).toEqual(['tripdata.yml: started']);
		expect(top.map((m) => [shown(m), state(m)?.open])).toEqual([
			[`${REFUSED}. ${FIX}\n_2 in a row · recovered 2026-12-18 09:00 UTC_`, false],
		]);
		expect(replies['1.0'].map((m) => m.text)).toEqual([
			failureText('tripdata.yml', REFUSED),
			startedText('tripdata.yml', at('2026-12-18T09:00:00Z')),
		]);
		expect(startedText('tripdata.yml', at('2026-12-18T09:00:00Z'))).toBe(
			':white_check_mark: *ctbk-clock started tripdata.yml again* — GitHub accepted its 2026-12-18 09:00 UTC dispatch.',
		);
	});
	it('if the history read fails, a failure still posts and a start is dropped', async () => {
		const failing = fakeFetch(401, { message: 'Bad credentials' }, 'ratelimited');
		expect(await tick(ENV, at('2026-12-16T09:00:00Z'), failing.fn)).toEqual([
			`tripdata.yml: ${REFUSED}`,
			'Slack: streak lookup failed (conversations.history: ratelimited); failure posted',
		]);
		expect(failing.top.map((m) => m.text)).toEqual([failureText('tripdata.yml', REFUSED)]);
		const started = fakeFetch(204, {}, 'ratelimited');
		expect(await tick(ENV, at('2026-12-16T09:00:00Z'), started.fn)).toEqual([
			'tripdata.yml: started',
			'Slack: streak lookup failed (conversations.history: ratelimited); recovery dropped',
		]);
		expect(started.top).toEqual([]);
	});
	it('without a token, posts that instead of calling GitHub', async () => {
		const { calls, fn, top } = fakeFetch(204);
		expect(await tick({ ...ENV, GH_DISPATCH_TOKEN: undefined }, at('2026-12-16T10:23:00Z'), fn)).toEqual([
			'health-watchdog.yml: no `GH_DISPATCH_TOKEN` secret',
			'Slack: failure posted',
		]);
		expect(calls.map((c) => c.url)).toEqual([...LOOKUP, 'https://slack.com/api/chat.postMessage']);
		expect(top.map((m) => m.text)).toEqual([failureText('health-watchdog.yml', 'no `GH_DISPATCH_TOKEN` secret')]);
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
