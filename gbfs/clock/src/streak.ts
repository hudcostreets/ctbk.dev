/** #ctbk-bot failure streaks, as `.github/actions/slack-notify/notify.py` keeps them, for this worker's notices.
 *
 * A failure posts to the channel, with the streak's state in message metadata. A repeat replies in its thread and
 * counts on the first post ("3 in a row · latest …"). The next success replies there and marks the first post
 * "recovered …". The open streak is found again in the channel's recent history (this worker has no storage), and
 * the metadata has `notify.py`'s shape, so `notify.py -k KEY -n` can add notes to these threads too. */

type Fetch = typeof fetch;

export const EVENT = 'ctbk_notice';
const LOOKBACK_DAYS = 60;
const NOTICE = /^(:[a-z0-9_+-]+:) \*([^*\n]+)\* — ([\s\S]+)$/;

/** A streak's state, carried in its first post's metadata. */
export interface State {
	key: string;
	status: 'fail' | 'ok';
	n: number;
	open: boolean;
	text: string;
	latest: string;
	end?: string;
	how?: string;
}

export interface Head { ts: string; state: State }

export const stamp = (t: Date) => `${t.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export function footer(s: State): string | null {
	const parts: string[] = [];
	if (s.n > 1) parts.push(`${s.n} in a row`);
	if (!s.open) parts.push(`${s.how} ${s.end}`);
	else if (s.n > 1) parts.push(`latest ${s.latest}`);
	return parts.length ? `_${parts.join(' · ')}_` : null;
}

/** `chat.postMessage` fields for a notice (`:emoji: *Title* — body`): the emoji and title are the sender, the body
 * (and `foot`) what the channel shows; `text` keeps the whole notice, for notifications. */
export function notice(channel: string, text: string, foot: string | null = null) {
	const m = text.match(NOTICE);
	if (!m) throw new Error(`not a notice: ${text}`);
	const [, icon, title, body] = m;
	return {
		channel,
		text: foot ? `${text}\n${foot}` : text,
		icon_emoji: icon,
		username: title,
		blocks: [{ type: 'section', text: { type: 'mrkdwn', text: foot ? `${body}\n${foot}` : body } }],
		unfurl_links: false,
	};
}

export class Slack {
	private botId?: string;

	constructor(private token: string, readonly channel: string, private fetchFn: Fetch = fetch) {}

	private async call(method: string, body: Record<string, unknown> | null, query?: Record<string, string>) {
		const url = `https://slack.com/api/${method}${query ? `?${new URLSearchParams(query)}` : ''}`;
		const auth = { Authorization: `Bearer ${this.token}` };
		const res = await this.fetchFn(url, body
			? { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }
			: { headers: auth });
		const out = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; [k: string]: unknown };
		if (!out.ok) throw new Error(`${method}: ${out.error ?? `HTTP ${res.status}`}`);
		return out;
	}

	/** This bot's newest post with streak `key` from the last 60 days, newest page first. */
	async head(key: string, now: Date): Promise<Head | null> {
		this.botId ??= (await this.call('auth.test', {})).bot_id as string;
		const oldest = (now.getTime() / 1000 - LOOKBACK_DAYS * 86400).toFixed(6);
		let cursor = '';
		do {
			const page = await this.call('conversations.history', null, {
				channel: this.channel, oldest, limit: '200', include_all_metadata: 'true', ...(cursor ? { cursor } : {}),
			}) as { messages?: { ts: string; bot_id?: string; metadata?: { event_type?: string; event_payload?: State } }[]; response_metadata?: { next_cursor?: string } };
			for (const m of page.messages ?? []) {
				const md = m.metadata;
				if (m.bot_id === this.botId && md?.event_type === EVENT && md.event_payload?.key === key) return { ts: m.ts, state: md.event_payload };
			}
			cursor = page.response_metadata?.next_cursor ?? '';
		} while (cursor);
		return null;
	}

	async post(text: string, threadTs?: string, state?: State): Promise<string> {
		const out = await this.call('chat.postMessage', {
			...notice(this.channel, text),
			...(threadTs ? { thread_ts: threadTs } : {}),
			...(state ? { metadata: { event_type: EVENT, event_payload: state } } : {}),
		});
		return out.ts as string;
	}

	/** Re-render a streak's first post from `state` (`chat.update` keeps the sender it was posted with). */
	async update(ts: string, state: State): Promise<void> {
		const { text, blocks } = notice(this.channel, state.text, footer(state));
		await this.call('chat.update', { channel: this.channel, ts, text, blocks, metadata: { event_type: EVENT, event_payload: state } });
	}
}

/** Report one outcome under `key`, returning a log line. A failure (`:x:`) opens a streak, or replies in the open one
 * and counts it there; a success closes an open streak in its thread, and posts nothing when none is open. If the
 * history read fails, a failure still posts (unthreaded) and a success is dropped, as in `notify.py`. */
export async function report(slack: Slack, key: string, text: string, now: Date): Promise<string | null> {
	const failed = text.startsWith(':x: ');
	const t = stamp(now);
	let head: Head | null = null;
	let lookup = '';
	try {
		head = await slack.head(key, now);
	} catch (e) {
		lookup = `streak lookup failed (${e instanceof Error ? e.message : e}); `;
	}
	const open = head?.state.open ? head : null;
	if (open && failed) {
		await slack.post(text, open.ts);
		await slack.update(open.ts, { ...open.state, n: open.state.n + 1, latest: t });
		return `Slack: failure ${open.state.n + 1} in a row`;
	}
	if (open) {
		await slack.post(text, open.ts);
		await slack.update(open.ts, { ...open.state, open: false, end: t, how: 'recovered' });
		return 'Slack: recovered';
	}
	if (!failed) return lookup ? `Slack: ${lookup}recovery dropped` : null;
	await slack.post(text, undefined, { key, status: 'fail', n: 1, open: true, text, latest: t });
	return `Slack: ${lookup}failure posted`;
}
