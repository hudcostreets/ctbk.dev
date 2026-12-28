# gbfs alerts: move to `@open-athena/thrds` 0.2.0

## Why

`gbfs/api/src/alerts.ts` is the one OA/HCCS project that already uses the thrds TS lib, but under its pre-transfer name and an unpinned branch: `"@rdub/thrds": "https://github.com/runsascoded/thrds#ts-dist"`, which the lockfile pins to `fa1b54a`. The package now lives at `Open-Athena/thrds` and publishes to npm as [`@open-athena/thrds`][npm]. 0.2.0 grew into a general Slack toolkit (see the [toolkit spec][toolkit]). The next re-lock would pull it in under the stale alias.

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
