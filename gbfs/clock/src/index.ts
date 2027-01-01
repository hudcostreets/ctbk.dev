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
import { notice, report, Slack, stamp } from './streak';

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

/** A failure notice: `:x:` and the title become the sender (`streak.notice`). */
export function failureText(workflow: string, problem: string): string {
	return `:x: *ctbk-clock couldn't start ${workflow}* — ${problem}. GitHub's own schedule still starts it, late. If the token expired or was revoked, make a new fine-grained PAT (Actions read/write on this repo) and \`wrangler secret put GH_DISPATCH_TOKEN\` in \`gbfs/clock\`.`;
}

export const failureMessage = (channel: string, workflow: string, problem: string) => notice(channel, failureText(workflow, problem));

/** The success that closes a workflow's open failure streak. */
export const startedText = (workflow: string, t: Date) => `:white_check_mark: *ctbk-clock started ${workflow} again* — GitHub accepted its ${stamp(t)} dispatch.`;

/** Start every workflow due at `t`. Returns one line per workflow, for the log. */
export async function tick(env: Env, t: Date, fetchFn: Fetch = fetch): Promise<string[]> {
	const lines: string[] = [];
	const slack = env.SLACK_BOT_TOKEN ? new Slack(env.SLACK_BOT_TOKEN, env.SLACK_CHANNEL, fetchFn) : null;
	for (const workflow of due(t)) {
		const problem = env.GH_DISPATCH_TOKEN ? await dispatch(env.REPO, workflow, env.GH_DISPATCH_TOKEN, fetchFn) : 'no `GH_DISPATCH_TOKEN` secret';
		lines.push(`${workflow}: ${problem ?? 'started'}`);
		if (!slack) {
			if (problem !== null) lines.push('no `SLACK_BOT_TOKEN` secret: failure not posted');
			continue;
		}
		// Each outcome goes to the workflow's streak: a failure opens or continues it, a success closes it.
		const text = problem === null ? startedText(workflow, t) : failureText(workflow, problem);
		try {
			const line = await report(slack, `ctbk-clock/${workflow}`, text, t);
			if (line) lines.push(line);
		} catch (e) {
			lines.push(`Slack post failed: ${e instanceof Error ? e.message : e}`);
		}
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
