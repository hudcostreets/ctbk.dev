# Slack: status senders and streak threads

Follows [`slack-app`](done/slack-app.md). Modeled on disky's deploy notices (`site/deploy-notify`, stateless) and scan threads (`cloud/src/dt_cloud/nominal.py`).

## Why

Every #ctbk-bot post showed the same `ctbk` avatar, while its first character (✅, ❌, 🚀, …) already said its status. Repeat failures of one workflow (e.g. the hourly health watchdog) each posted to the channel, and a fix posted nothing.

## Design

**Sender.** A notice is Slack mrkdwn whose first line reads `:emoji: *Title* — rest`. The emoji becomes the message's avatar (`icon_emoji`), the title its name (`username`, plain text, ≤80 chars), and the channel shows only the rest (`blocks`). `text` keeps the whole line: phone notifications and the Activity feed show it under the app's own name and icon, never the per-message sender. A title containing a link stays in the body.

Slack fixes the sender when a message is posted (`chat.update` ignores it), so only messages whose status never changes get one: workflow notices and the Worker's incidents. The Worker's monthly health report and daily replies are edited all day and keep the app's identity.

**Streaks** (`-k KEY`). Consecutive notices with the same key and status share one thread:
- The first is posted to the channel, with the streak's state in message metadata (`event_type: ctbk_notice`; `key`, `status`, `n`, `open`, `text`, `latest`, `end`, `how`).
- Each later one replies in its thread (extra replies folded in), and the first one's last line counts them: `3 in a row · latest 2026-12-15 16:00 UTC`.
- A notice of another status ends the streak (`… · recovered <t>` if it's `ok`, else `… · ended <t>`) and starts its own.
- `-c` (close-only, a workflow's success): reply in an open streak's thread and close it; post nothing if none is open.
- The open streak is found by scanning #ctbk-bot's top-level history (60 days) for the newest message from this bot with that key. Nothing else stores it.
- If that lookup fails, a failure posts a new streak and a recovery is dropped, with a warning on stderr.

The streak's first post notifies; repeats don't (thread replies reach only thread followers). Its count, edited in place, is what shows a failure is still going.

## Implementation

- `.github/actions/slack-notify/notify.py`: a `uv` script (`click`, `thrds` pinned to Open-Athena/thrds `d793000`, `py` HEAD: `section_blocks`, `fallback_text`, `iter_channel_history` with metadata, no resend after an ambiguous post). Logic is network-free behind a `Channel` protocol; `test_notify.py` drives it with a fake (run in `py-tests.yml`).
- `.github/actions/slack-notify/action.yml`: inputs `text`, `token`, `outcome` (`job.status` or a step's `outcome`), `recovered`, `key` (default `<workflow>/<job>`). Every caller now runs it on every outcome: failure posts `text`, success closes.
  - Callers: `tripdata`, `health-watchdog`, `gbfs-compact`, `api-check`, `engine-image`, `infra-drift`, `py-tests`, `reproc-image`, `gbfs` (D1 drift; worker deploys keyed per `matrix.worker`), `ci` (`rides-tl` and ride-animation steps, keyed separately).
- `www.yml`: deploys streak under `www-deploy` (🚀 runs, ❌ runs), the commit list as a reply.
- `ci.yml`: "tripdata month incomplete" streaks per month (`tripdata-incomplete:<ym>`, status `wait`) while the daily sync re-triggers it; "processing started" closes it. Other `ci.yml` notices get a sender only.
- `gbfs/api/src/healthReport.ts`: `sender()` mirrors `notify.py`'s split; `postUrgent` sends it, and the new `editUrgent` resends the blocks (an update that omits `blocks` keeps the old ones, which would hide the "Resolved" line).
- `slack-manifest.yml`: adds `chat:write.customize` and `channels:history` (#ctbk-bot is public). The app was reinstalled 2026-12-13; the token is unchanged.

## Status

Done. Live checks, read back from #ctbk-bot through `conversations.history` on 2027-01-01:
- [x] A workflow failure shows its emoji avatar and title as the sender (the Jan 1 compaction failure posted as `GBFS daily compaction (schedule) failed`, `:x:`); its repeat replied in the thread, and the first post ended `recovered 2027-01-01 15:10 UTC`.
- [x] Consecutive site deploys share a thread (`ctbk.dev deployed`, `:rocket:`; `15 in a row · latest 2027-01-01 18:02 UTC`). Failed deploys get their own sender (`ctbk.dev deploy FAILED`, `:x:`) and streak.
- [ ] A Worker incident shows 🚨 as its avatar. Unverified: the only incident since the Worker change (2026-12-11) predates the 2026-12-13 reinstall and still shows the app's identity. Its resolution edit does show the "Resolved" line. Check at the next incident.
