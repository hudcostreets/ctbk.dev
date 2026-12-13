# Dedicated Slack app for ctbk

Written by the `path` session on 2026-12-12. Goal: ctbk posts to #ctbk-bot as its own Slack app instead of borrowing the nj-crashes "Crash Bot" app's token.

## Why

Every ctbk post today uses the Crash Bot app's bot token (bot ID `B05HUMG4M35`, the same one #crash-bot posts with) and overrides `username='ctbk-bot'` / `icon_emoji=':bike:'` per message. Slack's mobile Activity feed and push notifications show the *app's* identity, not the per-message override, so ctbk alerts show up on phones as "NJ Crash Bot". PATH had the same problem and moved to its own "PATH Data" app (see [PATH's implementation](#reference-paths-implementation)); its posts now show their own name and avatar on mobile. Ryan's preference: more, more granular bots, one per project.

## Current state (as of `h/main` `92c3fbce`)

Channel `C0B5MKF28NP` (#ctbk-bot), hard-coded everywhere.

GitHub Actions, via `thrds.SlackClient` and secret `SLACK_BOT_TOKEN`, all with `username='ctbk-bot'`, `icon_emoji=':bike:'`:
- `.github/workflows/ci.yml`: month incomplete; processing started (its `ts` is captured); LUC churn needs review; rides-tl extend failed; animation extend failed; outcome (a reply in the started thread on success, top-level on failure)
- `.github/workflows/tripdata.yml`: new tripdata
- `.github/workflows/www.yml`: site deployed, deploy failed

GBFS API Worker (`gbfs/api`), secret `SLACK_BOT_TOKEN` (prod, and dev per `wrangler.toml`):
- `src/alerts.ts`: `SLACK_USERNAME = 'ctbk-bot'`, `SLACK_ICON_EMOJI = ':bike:'`, firing/resolved alerts
- `src/healthReport.ts`: the monthly health OP, edited in place with `chat.update`, with weekly/daily replies. OP and reply IDs are persisted (R2 outbox, per `specs/done/gbfs-loss-alerts.md`)

## Status

Done 2026-12-13. The `ctbk` app (`A0CS394N7T8`, bot `B0CS8UR6X8C`) posts everything ctbk sends to #ctbk-bot.
- **Scopes audit**: `chat:write` only. Calls are `chat.postMessage` (GHA via `thrds` 0.4.0 `post` / `sync`, the `slack-notify` action, the Worker) and `chat.update` (the Worker's health report and resolved alerts). No `conversations.*` reads: `www.yml` and `tripdata.yml` call `sync(Thread(...))` without a `thread_ts`, so `thrds` only posts, and the Worker keeps its message IDs in R2. `auth.test` needs no scope.
- **Overrides dropped** everywhere (`username` / `icon_emoji` in `ci.yml`, `www.yml`, `tripdata.yml`, `.github/actions/slack-notify`, `gbfs/api/src/{alerts,healthReport}.ts`), so no `chat:write.customize`.
- **Manifest**: `slack-manifest.yml`, name and bot display name `ctbk`. The app was created from it; the live App Manifest page shows the same YAML plus three Slack defaults (`pkce_enabled`, `is_mcp_enabled`, `app_level_token_rotation_enabled`, all `false`).
- **Icon**: `www/public/slack/icon.svg` plus a 1024px `icon.png`: a bike under a bar chart, on `#123047`. Checked at 36px on dark and light backgrounds; uploaded under Basic Information → Display Information.
- **`cant_update_message`**: `healthReport.ts` `edited()` turns that refusal into `false`. A current-month OP the app can't edit starts a new thread from today's reply (the old message IDs are dropped, so nothing retries them); a closed month's old thread is left as is; a resolved incident it can't edit gets a reply in its thread instead. Tests: `alerts.test.ts` "after a switch of Slack apps…", `healthReport.test.ts` "leaves a previous month alone…".
- **Rollout order**: the Actions secret first, then the push (`aacfce5e`, deployed to prod by `gbfs.yml`), then the Worker secrets (prod and dev). Swapping the Worker token before the new code was live would have made the old code throw on every refresh of the Crash Bot's December OP.
- **Verified**: the `www.yml` deploy post (11:12 EST) and the Worker's new December OP and day reply (11:25 EST) are from `B0CS8UR6X8C`. `auth.test` on `.envrc`'s token returns `ctbk`. Of the nine `ctbk-gbfs-*` Workers, only `ctbk-gbfs-api` and `ctbk-gbfs-api-dev` hold `SLACK_BOT_TOKEN`, both replaced; the repo's only Slack secret is `SLACK_BOT_TOKEN`, replaced; no local env file besides `.envrc` mentions Slack.

## Plan

1. **Manifest**: add `slack-manifest.yml` at the repo root, modeled on PATH's (below). Ask Ryan for the app name; "ctbk" or "Citi Bike Data" are candidates, and the bot display name should match it.
   - Scopes: audit which Web API methods ctbk actually calls, in both the GHA Python and the Worker's TS (`@rdub/thrds`), and request only those. Likely `chat:write`; `channels:history` if anything reads history or thread replies (e.g. `thrds` `sync()` / `list_messages`); `chat:write.customize` only if ctbk keeps per-message `username`/`icon_*` overrides.
   - Consider dropping the overrides: with no override, posts use the app's own name and icon.
2. **Icon**: an original design (not Citi Bike's or Lyft's logo), committed as SVG plus a 1024px PNG alongside the manifest (or under the site's `public/`, if per-message `icon_url` variants are wanted, as PATH did). The manifest can't set an icon, so it gets uploaded by hand under Basic Information → Display Information. Check it at 36px on dark and light backgrounds.
3. **Create and install**: build a one-click create link, `https://api.slack.com/apps?new_app=1&manifest_yaml=<URL-encoded manifest>`, and give it to Ryan (or `/tee` it in the HCCS Chrome profile). Ryan clicks Create, then Install, then invites the bot to #ctbk-bot.
4. **Token rollout**: Ryan puts the new bot token in ctbk's `.envrc` (mode 600). Then pipe it, never pass it in argv, into:
   - the `hudcostreets/ctbk.dev` Actions secret `SLACK_BOT_TOKEN` (`gh secret set SLACK_BOT_TOKEN < <(…)`, or similar)
   - the Worker secret in every environment that posts (`wrangler secret put SLACK_BOT_TOKEN [--env …]`)
5. **Messages the new app can't edit**: `chat.update` only works on messages the same app posted. Anything posted before the switch, notably the current monthly health OP, fails to update with `cant_update_message`. Pick one:
   - switch at a month boundary, so the next monthly OP is new; or
   - (better) on `cant_update_message`, have the reporter start a fresh OP and carry on.

   Also check whether `thrds` `sync()` in `www.yml` edits earlier messages it finds by text or username. If it does, match on the app's own `bot_id` (from `auth.test`), as PATH's `latest_bot_message` does.
6. **Verify**:
   - A GHA post and a Worker post both land with the new `bot_id` (`conversations.history`), and both show the new name and icon on mobile.
   - The monthly report keeps working across the switch.
   - Nothing in ctbk still holds the Crash Bot token: grep workflows, Worker secrets and `.envrc`.

## Acceptance

- `slack-manifest.yml` is committed and matches the live app (App Manifest page in app settings).
- The icon source and PNG are committed, and the icon is uploaded.
- No ctbk post uses `B05HUMG4M35`.
- The health report and alerts survive the switch, with no `cant_update_message` loop.

## Reference: PATH's implementation

- [`slack-manifest.yml`][path-manifest]: the manifest, with comments on scopes and the hand-uploaded icon
- [`3450a11`][path-3450a11]: dedicated app, and matching the app's own `bot_id` when finding its threads
- [`7c237f2`][path-7c237f2]: icon plus badged per-message `icon_url` variants (`www/public/slack/`)

Related: [Slack app manifest reference][manifest-ref] (no icon field), [`apps.manifest.update`][manifest-update].

[path-manifest]: https://github.com/hudcostreets/path/blob/main/slack-manifest.yml
[path-3450a11]: https://github.com/hudcostreets/path/commit/3450a11
[path-7c237f2]: https://github.com/hudcostreets/path/commit/7c237f2
[manifest-ref]: https://docs.slack.dev/reference/app-manifest
[manifest-update]: https://docs.slack.dev/reference/methods/apps.manifest.update
