/** Starts this repo's scheduled GitHub workflows on time.
 *
 * GitHub starts scheduled runs late under load, and drops some. In December 2026 this repo's 00:15Z daily
 * compaction started 7–19h late, and the hourly health watchdog ran about 6 times in 4 days. This worker's minute
 * cron starts each workflow in `SCHEDULES` via `workflow_dispatch` at its own cron times. The workflows keep their
 * `schedule:` triggers as a fallback, so a run can start twice: each is either idempotent or serialized by a
 * `concurrency` group.
 *
 * It's a worker of its own, not part of the api worker, because `health-watchdog.yml` exists to catch the api
 * worker dying. */
import { cronMatches } from './cron';
import { SCHEDULES } from './schedules';

export interface Env {
	/** Fine-grained PAT `ctbk-clock`: Actions read/write on this repo only. Expires 2027-12-16. */
	GH_DISPATCH_TOKEN?: string;
	SLACK_BOT_TOKEN?: string;
	REPO: string;
	SLACK_CHANNEL: string;
	GIT_SHA?: string;
}

type Fetch = typeof fetch;

/** The workflows whose crons fire at this UTC minute, sorted. */
export function due(t: Date): string[] {
	return Object.entries(SCHEDULES).filter(([, crons]) => crons.some((c) => cronMatches(c, t))).map(([wf]) => wf).sort();
}

/** `null` once GitHub accepts the dispatch (204), else what went wrong. */
export async function dispatch(repo: string, workflow: string, token: string, fetchFn: Fetch = fetch): Promise<string | null> {
	const res = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': 'ctbk-clock',
		},
		body: JSON.stringify({ ref: 'main' }),
	});
	if (res.status === 204) return null;
	const body = await res.json().catch(() => ({})) as { message?: string };
	return `HTTP ${res.status}${body.message ? `: ${body.message}` : ''}`;
}

/** A failure notice, sent as its status: `:x:` as the avatar and the title as the sender's name. */
export function failureMessage(channel: string, workflow: string, problem: string) {
	const title = `ctbk-clock couldn't start ${workflow}`;
	const body = `${problem}. GitHub's own schedule still starts it, late. If the token expired or was revoked, make a new fine-grained PAT (Actions read/write on this repo) and \`wrangler secret put GH_DISPATCH_TOKEN\` in \`gbfs/clock\`.`;
	return {
		channel,
		text: `:x: *${title}* — ${body}`,
		icon_emoji: ':x:',
		username: title,
		blocks: [{ type: 'section', text: { type: 'mrkdwn', text: body } }],
		unfurl_links: false,
	};
}

/** Start every workflow due at `t`. Returns one line per workflow, for the log. */
export async function tick(env: Env, t: Date, fetchFn: Fetch = fetch): Promise<string[]> {
	const lines: string[] = [];
	for (const workflow of due(t)) {
		const problem = env.GH_DISPATCH_TOKEN ? await dispatch(env.REPO, workflow, env.GH_DISPATCH_TOKEN, fetchFn) : 'no `GH_DISPATCH_TOKEN` secret';
		lines.push(`${workflow}: ${problem ?? 'started'}`);
		if (problem === null) continue;
		if (!env.SLACK_BOT_TOKEN) {
			lines.push('no `SLACK_BOT_TOKEN` secret: failure not posted');
			continue;
		}
		const res = await fetchFn('https://slack.com/api/chat.postMessage', {
			method: 'POST',
			headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json; charset=utf-8' },
			body: JSON.stringify(failureMessage(env.SLACK_CHANNEL, workflow, problem)),
		});
		const posted = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
		if (!posted.ok) lines.push(`Slack post failed: ${posted.error ?? `HTTP ${res.status}`}`);
	}
	return lines;
}

export default {
	async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		ctx.waitUntil(tick(env, new Date(controller.scheduledTime)).then((lines) => {
			for (const line of lines) console.log(line);
		}));
	},
	/** The schedule and the deployed commit, for checking what's live. */
	async fetch(_req: Request, env: Env): Promise<Response> {
		return Response.json({ repo: env.REPO, sha: env.GIT_SHA ?? null, schedules: SCHEDULES });
	},
};
