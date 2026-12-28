import { SlackApiError } from '@open-athena/thrds';
import { describe, expect, it } from 'vitest';
import { HealthSlackClient, dailyReportText, edited, monthlyReportText, reportBlocks, sender, updateHealthReport } from './healthReport';
import type { HealthReportState } from './healthReport';
import type { FeedHealth } from './health';

describe('health report content', () => {
	it('finalizes a previous month from settled history and never assigns another day’s coverage to a retry', async () => {
		const partial = { date: '2026-05-31', settled: 1438, primary: 1430, backup: 1438, combined: 1438, recovered: 8, hours: [] };
		const complete = { ...partial, settled: 1440, backup: 1440, combined: 1440, recovered: 10 };
		const previous: HealthReportState = { month: '2026-05', threadTs: 'old-month', days: {
			'2026-05-31': { coverage: partial, conditions: {}, messageTs: 'old-day' },
		} };
		const edits: Array<[string, string]> = [];
		const slack = {
			editReport: async (id: string, text: string) => { edits.push([id, text]); },
			edit: async (id: string, text: string) => { edits.push([id, text]); },
			postReport: async () => ({ id: 'new-month' }), post: async () => ({ id: 'new-day' }),
			postUrgent: async () => ({ id: 'urgent' }), editUrgent: async () => {},
		};
		const snapshot = { generatedAt: Date.parse('2026-06-01T00:01:00Z') / 1000, feed: {
			latestPoll: null, drift: null, todayCount: 0, todayExpected: 0, last7Days: [],
			coverageHistory: [complete], coverage: { complete: true, today: complete, missing: [], unexplained: [], recent: { primary: [], backup: [], combined: [] } },
		} satisfies FeedHealth };
		const report = await updateHealthReport(slack, previous, {}, [], snapshot, '2026-06-01T00:01:00Z', async () => {});
		expect(edits).toEqual([
			['old-month', monthlyReportText({ ...previous, days: { '2026-05-31': { ...previous.days['2026-05-31'], coverage: complete } } }, {}, '2026-06-01T00:01:00Z', true)],
			['old-day', dailyReportText('2026-05-31', { ...previous.days['2026-05-31'], coverage: complete }, true)],
		]);
		expect(report.days['2026-06-01'].coverage).toBe(null);
		expect(previous.days['2026-05-31'].coverage).toEqual(partial);
	});

	it('leaves a previous month alone when its thread belongs to another Slack app', async () => {
		const previous: HealthReportState = { month: '2026-05', threadTs: 'old-month', days: {
			'2026-05-31': { coverage: null, conditions: {}, messageTs: 'old-day' },
		} };
		const calls: string[] = [];
		const slack = {
			editReport: async (id: string) => { calls.push(`editReport ${id}`); throw new SlackApiError('chat.update', 'cant_update_message', 200); },
			edit: async (id: string) => { calls.push(`edit ${id}`); throw new SlackApiError('chat.update', 'cant_update_message', 200); },
			postReport: async () => { calls.push('postReport'); return { id: 'new-month' }; },
			post: async (_text: string, parent?: string) => { calls.push(`post ${parent}`); return { id: 'new-day' }; },
			postUrgent: async () => ({ id: 'urgent' }), editUrgent: async () => {},
		};
		const snapshot = { generatedAt: Date.parse('2026-06-01T00:01:00Z') / 1000, feed: {
			latestPoll: null, drift: null, todayCount: 0, todayExpected: 0, last7Days: [], coverageHistory: [],
		} satisfies FeedHealth };
		const report = await updateHealthReport(slack, previous, {}, [], snapshot, '2026-06-01T00:01:00Z', async () => {});
		expect(calls).toEqual(['editReport old-month', 'postReport', 'post new-month']);
		expect(report).toEqual({ month: '2026-06', threadTs: 'new-month', updatedAt: '2026-06-01T00:01:00Z', days: {
			'2026-06-01': { coverage: null, conditions: {}, messageTs: 'new-day', body: dailyReportText('2026-06-01', { coverage: null, conditions: {} }) },
		} });
	});

	it('a Slack error other than an edit refusal still fails the update', async () => {
		const previous: HealthReportState = { month: '2026-06', threadTs: 'op', days: {} };
		const slack = {
			editReport: async () => { throw new SlackApiError('chat.update', 'ratelimited', 429); },
			edit: async () => {}, postReport: async () => ({ id: 'new' }), post: async () => ({ id: 'day' }), postUrgent: async () => ({ id: 'urgent' }), editUrgent: async () => {},
		};
		const snapshot = { generatedAt: 0, feed: { latestPoll: null, drift: null, todayCount: 0, todayExpected: 0, last7Days: [], coverageHistory: [] } satisfies FeedHealth };
		await expect(updateHealthReport(slack, previous, {}, [], snapshot, '2026-06-01T00:01:00Z', async () => {})).rejects.toMatchObject({ method: 'chat.update', code: 'ratelimited', message: 'chat.update: ratelimited' });
	});

	it('shows recovery, episode count, UTC week rollups and measured coverage literally', () => {
		const day = {
			coverage: { date: '2026-10-20', settled: 10, primary: 7, backup: 10, combined: 10, recovered: 3, hours: [] },
			conditions: {
				'feed-redundancy': { starts: 4, active: false, changedAt: '2026-10-20T08:00:00.000Z', text: ':warning: *GBFS feed redundancy degraded* — primary missing 3/10 recent minute slots' },
				'pyramid-tip-stale:smg-v1': { starts: 1, active: true, changedAt: '2026-10-20T12:00:00.000Z', text: ':warning: *Pyramid tip stale* — `smg-v1` newest shard ends 36.0h ago\nsecond line' },
			},
		};
		expect(dailyReportText('2026-10-20', day).split('\n')).toEqual([
			'*2026-10-20 UTC — GBFS health*',
			'10/10 minute slots observed · primary 7 · backup 10 · backup recovered 3 · combined gaps 0',
			':white_check_mark: *Resolved* · feed-redundancy · 4 episode(s) · 2026-10-20 08:00 UTC',
			'>*GBFS feed redundancy degraded* — primary missing 3/10 recent minute slots',
			':warning: *Active* · pyramid-tip-stale:smg-v1 · 1 episode(s) · 2026-10-20 12:00 UTC',
			'>*Pyramid tip stale* — `smg-v1` newest shard ends 36.0h ago',
			'>second line',
			'<https://ctbk.dev/health/feed|Feed coverage> · <https://ctbk.dev/health|Pipeline health>',
		]);
		const report: HealthReportState = { month: '2026-10', days: { '2026-10-20': day } };
		expect(monthlyReportText(report, {}, '2026-10-20T08:01:00.000Z').split('\n')).toEqual([
			'*GBFS health · 2026-10*', ':white_check_mark: No active alert conditions',
			'Updated 2026-10-20 08:01 UTC · UTC weeks below',
			'• Week 2026-10-19: 10/10 minute slots across 1 observed day(s); 3 recovered by backup; 5 alert episode(s)',
			'Minute slots measure observations, not every upstream generation. Daily replies are edited in place; only critical incidents broadcast.',
			'<https://ctbk.dev/health|Pipeline health> · <https://ctbk.dev/health/feed|Coverage details>',
		]);
	});
});

describe('Slack health image transport', () => {
	it('edits replace image blocks with a new URL, retain accessible text, and broadcast only critical replies', async () => {
		const calls: Array<{ method: string; payload: unknown }> = [];
		const slack = new HealthSlackClient({ token: 'test', channel: 'channel', fetch: async (input, init) => {
			calls.push({ method: String(input).split('/').at(-1)!, payload: JSON.parse(init!.body as string) });
			return new Response(JSON.stringify({ ok: true, ts: 'message' }));
		} });
		await slack.postReport('First', 'https://ctbk.dev/card.png?v=1');
		await slack.editReport('message', 'Updated', 'https://ctbk.dev/card.png?v=2');
		await slack.postUrgent('Combined loss', 'month');
		expect(calls).toEqual([
			{ method: 'chat.postMessage', payload: { channel: 'channel', text: 'First', blocks: reportBlocks('First', 'https://ctbk.dev/card.png?v=1'), unfurl_links: false, unfurl_media: false } },
			{ method: 'chat.update', payload: { channel: 'channel', ts: 'message', text: 'Updated', blocks: reportBlocks('Updated', 'https://ctbk.dev/card.png?v=2'), unfurl_links: false, unfurl_media: false } },
			{ method: 'chat.postMessage', payload: { channel: 'channel', text: 'Combined loss', thread_ts: 'month', reply_broadcast: true, unfurl_links: false, unfurl_media: false } },
		]);
		expect(reportBlocks('Updated', 'https://ctbk.dev/card.png?v=2')).toEqual([
			{ type: 'section', text: { type: 'mrkdwn', text: 'Updated' } },
			{ type: 'image', image_url: 'https://ctbk.dev/card.png?v=2', alt_text: 'Recent GBFS minute coverage: primary, backup, combined. Gaps and backup recovery are separate.' },
		]);
	});
});

describe('edited', () => {
	/** A real client whose every call Slack refuses with `error`. */
	const refusing = (error: string) => new HealthSlackClient({ token: 'test', channel: 'channel', fetch: async () =>
		new Response(JSON.stringify({ ok: false, error })) });
	const editReport = (slack: HealthSlackClient) => () => slack.editReport('old-month', 'Updated', 'https://ctbk.dev/card.png?v=2');

	it("is false when Slack refuses to edit another app's message", async () => {
		expect(await edited(editReport(refusing('cant_update_message')))).toBe(false);
	});

	it('rethrows any other refusal', async () => {
		const failure = edited(editReport(refusing('message_not_found')));
		await expect(failure).rejects.toBeInstanceOf(SlackApiError);
		await expect(failure).rejects.toMatchObject({ method: 'chat.update', code: 'message_not_found', message: 'chat.update: message_not_found' });
	});
});

const STALE = ':rotating_light: *Both GBFS feeds stale or unobserved* — freshest upstream observation 6.0 min; neither feed protects new data (threshold: 5 min)';
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });

describe('incident sender', () => {
	it('moves the leading emoji to the avatar and the bold title to the name', () => {
		expect(sender(STALE)).toEqual({
			icon_emoji: ':rotating_light:',
			username: 'Both GBFS feeds stale or unobserved',
			blocks: [section('freshest upstream observation 6.0 min; neither feed protects new data (threshold: 5 min)')],
		});
	});

	it('keeps later lines, e.g. the resolution an edit appends', () => {
		expect(sender(`${STALE}\n:white_check_mark: *Resolved* — fresh again · 2026-12-11 16:13 UTC`).blocks).toEqual([
			section('freshest upstream observation 6.0 min; neither feed protects new data (threshold: 5 min)\n:white_check_mark: *Resolved* — fresh again · 2026-12-11 16:13 UTC'),
		]);
	});

	it('names are plain text, at most 80 characters; linked titles stay in the body; no leading emoji, no sender', () => {
		expect(sender(':warning: *`rides_tl` extend _failed_*').username).toBe('rides_tl extend failed');
		expect(sender(`:x: *${'x'.repeat(100)}*`).username).toBe(`${'x'.repeat(79)}…`);
		expect(sender(':x: *<u|feed> stale* — now')).toEqual({ icon_emoji: ':x:', blocks: [section('*<u|feed> stale* — now')] });
		expect(sender('Combined loss')).toEqual({});
	});
});

describe('Slack incident transport', () => {
	it('posts an incident as its status and edits resend its blocks', async () => {
		const calls: Array<{ method: string; payload: unknown }> = [];
		const slack = new HealthSlackClient({ token: 'test', channel: 'channel', fetch: async (input, init) => {
			calls.push({ method: String(input).split('/').at(-1)!, payload: JSON.parse(init!.body as string) });
			return new Response(JSON.stringify({ ok: true, ts: 'incident' }));
		} });
		const resolved = `${STALE}\n:white_check_mark: *Resolved* — fresh again`;
		await slack.postUrgent(STALE, 'month');
		await slack.editUrgent('incident', resolved);
		expect(calls).toEqual([
			{ method: 'chat.postMessage', payload: {
				channel: 'channel', text: STALE, icon_emoji: ':rotating_light:', username: 'Both GBFS feeds stale or unobserved',
				blocks: [section('freshest upstream observation 6.0 min; neither feed protects new data (threshold: 5 min)')],
				thread_ts: 'month', reply_broadcast: true, unfurl_links: false, unfurl_media: false,
			} },
			{ method: 'chat.update', payload: {
				channel: 'channel', ts: 'incident', text: resolved,
				blocks: [section('freshest upstream observation 6.0 min; neither feed protects new data (threshold: 5 min)\n:white_check_mark: *Resolved* — fresh again')],
				unfurl_links: false, unfurl_media: false,
			} },
		]);
	});
});
