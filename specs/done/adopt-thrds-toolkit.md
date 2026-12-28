# gbfs alerts: move to `@open-athena/thrds` 0.2.0

Done 2026-12-28 (ctbk): see "Done" at the end. The pin, the import's file and two code changes differ from the plan below.

## Why

`gbfs/api/src/healthReport.ts` (`HealthSlackClient`, used by `alerts.ts`) is the one OA/HCCS project that already uses the thrds TS lib, but under its pre-transfer name and an unpinned branch: `"@rdub/thrds": "https://github.com/runsascoded/thrds#ts-dist"`, which the lockfile pins to `fa1b54a`. The package now lives at `Open-Athena/thrds` and publishes to npm as [`@open-athena/thrds`][npm]. 0.2.0 grew into a general Slack toolkit (see the [toolkit spec][toolkit]). The next re-lock would pull it in under the stale alias.

## Change (one commit)

1. `gbfs/api/package.json`: replace the dependency with `"@open-athena/thrds": "^0.2.0"`. Until 0.2.0 is on npm, pin the dist build by SHA instead of the branch: `"@open-athena/thrds": "https://github.com/Open-Athena/thrds#30c4ecf"` (`ts-dist` at `0.2.0-dist.0d6869f`). Re-lock with `pnpm install`.
2. `src/alerts.ts`: `import { SlackClient } from '@open-athena/thrds'`, and update the doc comment at `:12`.
3. Verify: the alerts tests pass unchanged, and `pnpm typecheck` + `wrangler deploy --dry-run` succeed.

## Behavior under 0.2.0

Nothing ctbk relies on changes:
- `sync({messages: [firingText]})` still posts a fresh OP. `sync({messages: [firingText, resolvedText]}, {threadTs})` still SKIPs the OP and POSTs the reply, since plain-text messages still compare as text.
- `list` now paginates `conversations.replies` and asks for `include_all_metadata`. That's harmless for two-message threads.
- Errors are now `SlackApiError` (`.code` = Slack's error), not a bare `Error`. `applyTransition` catches everything and logs it, so this only changes the log text.
- 429s and `ratelimited` bodies are retried (3×). There's a 30 s per-request timeout.

## Optional, later

- **Pace and retries:** `new SlackClient({..., onRetry: (r) => console.warn(r)})` makes rate-limit retries visible in Worker logs.
- **Moving the state into a `SlotStore`:** the firing/resolved state is an R2 JSON blob holding `threadTs` + `firingText`. It's a natural `syncSlots` shape: key `alert:<ruleId>`, parent = firing text, slot `resolved`. Adopting it would mean writing a small `SlotStore` over that blob (or keeping a separate `thrds:slots:` object in R2). Not worth it for a two-message thread unless the alert grows more replies, e.g. periodic "still firing" updates. Then it pays off: post once, edit in place, crash-safe.

[npm]: https://www.npmjs.com/package/@open-athena/thrds
[toolkit]: https://github.com/Open-Athena/thrds/blob/ts/specs/done/slack-toolkit-reuse.md

## While migrating: toolkit gaps go back to thrds

Work against the pinned dist SHA; `@open-athena/thrds@^0.2.0` on npm comes only after every consumer runs on a dist SHA. If the toolkit is missing something or gets something wrong, don't patch `node_modules` or fork its code here. Write `specs/<this-project>-<topic>.md` in the thrds TS worktree (`~/c/thrds/wt/ts/specs/`) with the case and a repro (a `fakeChannel` test is ideal); the thrds session fixes it and pushes a new `ts-dist` SHA to bump to. A small local workaround meanwhile is fine; list it in this spec so it gets removed later.

## Done (ctbk, 2026-12-28)

- **Pin:** `"@open-athena/thrds": "github:Open-Athena/thrds#9d82618"` (`ts-dist` at `0.2.0-dist.627e24b`, the newest build when thrds asked), not `30c4ecf`. Switch to `^0.2.0` once it's on npm.
- **Import:** `SlackClient` is imported in `src/healthReport.ts`, not `alerts.ts`. `HealthSlackClient` extends it with report and incident posts (image blocks, sender overrides).
- **Two changes the plan didn't foresee:**
  - 0.2.0 has no protected `request()`. `HealthSlackClient`'s four calls use the public `api(method, body)`. Their payloads are unchanged, and `chat.postMessage` / `chat.update` still go as JSON, so the transport tests pass unchanged.
  - Errors are now `SlackApiError`, with the message `<method>: <code>`, not `Slack API error: <code>`. `edited()` matched that old text exactly, so under 0.2.0 an edit of a message another Slack app posted would have thrown instead of returning false, and the alerts run would have failed. It now checks `e instanceof SlackApiError && e.code === 'cant_update_message'`.
- **Tests:** the fakes that threw `new Error('Slack API error: …')` (`healthReport.test.ts`, `alerts.test.ts`) now throw `SlackApiError`. A new `edited` test runs a real `HealthSlackClient` against a Slack reply of `cant_update_message`: it failed with the old check and passes with the new one. A second case checks that any other refusal is rethrown. `tsc --noEmit` is clean; vitest: 27 files, 372 tests pass.
- **Bundle:** `wrangler deploy --dry-run` succeeds (4745 KiB, 1546 KiB gzipped). Only thrds' Slack transport is bundled (`api`, `core`, `hash`, `linked`, `slack-methods`, `slack`). The React-using modules and `yaml` aren't, even though 0.2.0 lists `react` as a peer dependency.
- **Not done:** the "Optional, later" items (`onRetry` logging, a `SlotStore`).
