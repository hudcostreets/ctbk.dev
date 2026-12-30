# Adopt `@open-athena/auth`'s session log for hosted movies

Handoff from the `oa/auth` session, 2026-10-25. This picks up `specs/auth-session-logging-extraction.md` (on the `movie-hosted` worktree, `wt/movie-hosted`). That spec is now done in auth (auth's `specs/done/ctbk-session-logging-extraction.md`), so this is CTBK's half: its "CTBK integration" section, plus next step 3 of `specs/hosted-movie-export.md`.

## Pin

`www/package.json`: `"@open-athena/auth": "github:Open-Athena/auth#22e6df1"`, the stable `dist` build of auth `fd8dd1e`. `movie-hosted` pins `0e81fea` (auth `b3eb445`). Between the two, auth gained the session log, link email binding, and opt-in multiple logins. Nothing changes for an app that doesn't opt in, but re-run the signup Playwright tests after bumping. Read auth's README "Session Log" section first.

## Server (`www/server/worker.ts`)

`sessionLogRoutes` is framework-neutral (`(req, ctx?) => Promise<Response | null>`), so mount it in the Worker's router:

```ts
import { fromGate, sessionLogRoutes } from '@open-athena/auth/session-log'
import { d1SessionLogStore } from '@open-athena/auth/session-log/d1'

// one instance per isolate: it caches the switch for 60 s and throttles purges
let slog: ReturnType<typeof sessionLogRoutes> | null = null
const sessionLog = (env: Env) => (slog ??= sessionLogRoutes({
  store: d1SessionLogStore(env.DB),
  ...fromGate(gate(env), { adminScope: /* CTBK's admin scope */ }),
  appEvents: {
    'movie.queued': ['query', 'format', 'jobId'],
    'movie.failed': ['jobId', 'reason'],
    'movie.cancelled': ['jobId'],
    'movie.download': ['jobId'],
    // movie control changes: declare each, scalar fields only
  },
}))
// in fetch: const r = await sessionLog(env)(request, ctx); if (r) return r
```

- Admin identity is separate from "any verified email" (`ADMIN_EMAILS`). If CTBK's admins aren't marked by a gate scope, write `requireAdmin` directly instead of using `fromGate`'s. It returns `{ who }` or a 401/403 `Response`.
- `identify` must return null for anonymous map viewers, so public map traffic is never logged. That is `fromGate`'s default (`anonymous: false`).
- `onSwitch` is the hook for recording switch changes in CTBK's audit log, if it wants them.
- Field names in the `appEvents` example above are placeholders. Use what the existing job lifecycle audit hook already carries. Values must be scalars: the server refuses anything else.

## Schema

The schema is a separate track. Apply auth's `migrations/session-log/0001_session_log.sql` (`CREATE … IF NOT EXISTS`) to `ctbk-movies` and to the local D1. The isolated D1 already has auth's core migrations. Also check whether auth's core `0003`/`0004` (retained logins) are needed. They're only used if CTBK opts into `retained`, but applying them is harmless and keeps the schema in step with the pin.

## Client

- App root (`www/src`): `void bootSessionLog({ build: import.meta.env.VITE_BUILD_SHA /* or CTBK's build id */ })`. While logging is off, this costs one request per page load. The logger chunk loads lazily.
- In `MovieStudio.tsx`: `slog('movie.queued', { … })` and similar, beside the existing lifecycle calls. Add declared events for the movie controls (settings changes), carrying the movie query so an admin can reopen the same view.
- `/admin/sessions`: mount `SessionList` / `SessionView` from `@open-athena/auth/react/session-log`, with `SessionLogSwitch` on the admin page. Add `@open-athena/auth/react/session-log.css` unless CTBK styles them itself. The auth demo's `demo/src/pages/Sessions.tsx` shows URL-param wiring for the list filters.
- Mark any input whose contents should be logged with `data-log-input`. Nothing else's contents are logged.

## Verify

- A unit test that the Worker refuses session-list and session-detail without admin, and that an undeclared app event is refused.
- CIC locally:
  1. Turn logging on.
  2. Queue a movie, cancel it, and change controls.
  3. Check that `/admin/sessions` shows those events with the query and build, and that `key`/`code`/`token` and signed S3 params are masked.
- Then do the same on the isolated preview Worker. Don't deploy to the primary site as part of this: that stays step 4 of `hosted-movie-export.md`.
