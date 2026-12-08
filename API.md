# API

All endpoints are JSON unless noted. Authentication is either a session cookie
(`adnova_session`, set by login/registration) or an API token:
`Authorization: Bearer adnova_…`.

**CSRF/origin rules**

- Mutating requests authenticated by cookie require `x-adnova-csrf` to equal the `adnova_csrf`
  cookie value, and an `Origin` matching `ADNOVA_PUBLIC_URL`, `ADNOVA_TRUSTED_ORIGINS` or the
  request host.
- Bearer-token requests skip CSRF (browsers cannot set that header cross-site) and still require
  a valid token.
- `GET /api/auth/csrf` issues the cookie and returns `{ "csrfToken": "…" }`.

Errors are `{ "error": string, "requestId"?: string }` with `400/401/403/404/409/413/415/429/5xx`.

## Health

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/health` | Public. `{ ok, service: "adnova", version, time }` |

## Authentication

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/api/auth/csrf` | – | Sets CSRF cookie, returns token |
| POST | `/api/auth/register` | `{ email, password, name? }` | 201 + session cookie (first user becomes admin) |
| POST | `/api/auth/login` | `{ email, password }` | 200 + session cookie |
| POST | `/api/auth/logout` | `{}` | Clears the session |
| GET | `/api/auth/me` | – | User, spend cap (`spendUncapped`), models, templates |
| PATCH | `/api/auth/profile` | `{ name }` | Updates the display name |
| POST | `/api/auth/password` | `{ current, next }` | Rehashes and invalidates sessions |
| GET | `/api/auth/tokens` | – | Token list (prefix only) |
| POST | `/api/auth/tokens` | `{ name }` | 201 `{ token, id }` — shown once |
| DELETE | `/api/auth/tokens/:id` | – | Revokes |

## Projects

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/api/projects` | – | Owned and shared projects |
| POST | `/api/projects` | `{ name, description?, template? }` | 201 `{ project }` |
| GET | `/api/projects/:id` | – | Project, workspace path, preview, recent activity |
| PATCH | `/api/projects/:id` | `{ name?, description? }` | Update metadata |
| DELETE | `/api/projects/:id` | – | Owner only; workspace moves to the trash directory |

Templates: `empty`, `static-site`, `vite-react`, `node-api` (`GET /api/templates`).

## Files

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/files?path=.&depth=3` | `{ entries: [{ path, type, size? }] }` |
| GET | `/api/projects/:id/file?path=…` | `{ content, size, mtime, binary }` (2 MB limit) |
| PUT | `/api/projects/:id/file` | `{ path, content, expectedMtime?, createOnly? }`; stale mtime or an existing path with `createOnly` → 409 |
| POST | `/api/projects/:id/directory` | `{ path }` |
| DELETE | `/api/projects/:id/file?path=…` | Recursive; refuses the workspace root |
| POST | `/api/projects/:id/upload` | `multipart/form-data` with `file` and `path`; 10 MB |
| GET | `/api/projects/:id/download?path=…` | Raw file |
| GET | `/api/projects/:id/export` | `.tar.gz` of the workspace |
| GET | `/api/projects/:id/search?q=…` | `{ matches: [{ file, line, text }] }` |

Traversal outside the workspace returns `400` with `Path escapes the workspace`.

## Git

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/git/status` | `{ branch, changes, ahead, behind, clean, isRepo }` |
| GET | `/api/projects/:id/git/diff?path=&staged=1` | Unified diff text |
| GET | `/api/projects/:id/git/log` | `{ commits, branches }` |
| POST | `/api/projects/:id/git/init` | Creates the repository if needed |
| POST | `/api/projects/:id/git/commit` | `{ message }` → `{ ok, output }` |
| POST | `/api/projects/:id/git/branch` | `{ branch }` (checkout or create) |
| POST | `/api/projects/:id/git/revert` | `{ path }` (discard unstaged changes) |

Pushing is intentionally absent from the HTTP API: an agent may propose `git push`, which
requires interactive approval and a configured remote.

## Agent runs

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/messages?conversationId=` | Transcript and recent runs |
| POST | `/api/projects/:id/chat` | `{ message, model?, conversationId?, context?, pickedElements?, artifactIds? }` → 202 `{ runId, conversationId }`. `pickedElements` is an optional array of `{ selector, tag, text, rect, styles, screenshotUrl }` from the preview picker; its bounded text is added to run context and its stored crop is attached when the model supports vision. `artifactIds` pins up to 8 project data library entries into the run context; the agent can read the rest by name. 403 when the plan excludes the model, 429 when the account's daily token budget is spent |
| GET | `/api/runs/:id` | Run status, subtasks, usage, full event history |
| GET | `/api/runs/:id/events` | `text/event-stream`, replays history then streams live |
| POST | `/api/runs/:id/cancel` | Aborts the run |
| POST | `/api/runs/:id/pause` | Pauses between steps |
| POST | `/api/runs/:id/resume` | Resumes |
| POST | `/api/runs/:id/approve` | `{ callId, approved }` |
| POST | `/api/runs/:id/answer` | `{ callId, answer }` for an `ask_user` question; `answer: null` dismisses it |
| GET | `/api/runs/:id/review` | The run's cumulative diff split into hunks; 404 when no checkpoint exists |
| POST | `/api/runs/:id/review` | `{ files: [{ path, hash, accepted: [hunkIndexes] }] }` — keeps accepted hunks, restores the rest from the checkpoint |
| POST | `/api/runs/:id/restore` | Undoes the whole run: restores checkpointed files and removes text files it added. 409 while the run is live |

### Event types

`run_started`, `step_started`, `assistant_delta`, `assistant_message`, `tool_call`,
`tool_result`, `approval_required`, `approval_resolved`, `run_paused`, `run_resumed`, `usage`,
`task_started`, `task_finished`, `run_finished`, `error`.

Every event has `{ type, runId, taskId?, at }`. Useful payloads:

```json
{ "type": "tool_call", "callId": "…", "name": "run_command", "args": { "command": "bun test" } }
{ "type": "tool_result", "callId": "…", "ok": false, "output": "exit=1\n…", "durationMs": 812 }
{ "type": "approval_required", "callId": "…", "name": "write_file", "reason": "Overwrite existing file src/app.ts", "args": {…} }
{ "type": "usage", "usage": { "promptTokens": 1200, "completionTokens": 340, "totalTokens": 1540 }, "costUsd": 0, "modelId": "ollama:qwen2.5-coder:7b" }
{ "type": "run_finished", "status": "success", "summary": "Implemented …" }
```

The server persists every event in `agent_events`, so a reload can reconstruct the run.

## Models and providers

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/models` | Models (each with `available`), default, spend cap, spend so far |
| GET | `/api/providers` | Provider view (never includes keys) |
| POST | `/api/providers/:id/test` | Forces a health probe |
| POST | `/api/providers` | Admin: upsert `{ id, kind, label, baseUrl, apiKey?, models? }` |
| DELETE | `/api/providers/:id` | Admin |

## Artifacts

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/artifacts?all=1` | Metadata list (title, kind, size, author); newest 100 by default, `all=1` for a complete export |
| POST | `/api/projects/:id/artifacts` | `{ title, kind?: "doc"\|"table", content }` → 201 |
| GET | `/api/artifacts/:id` | Full content |
| DELETE | `/api/artifacts/:id` | Owner or admin |

Agents create artifacts with the `create_artifact` tool; documents are Markdown and tables are CSV.

## Project secrets

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/secrets` | Names and update times only; values are never returned |
| PUT | `/api/projects/:id/secrets/:name` | `{ value }`; names are ENV_VAR style, values up to 8 KB, encrypted at rest |
| DELETE | `/api/projects/:id/secrets/:name` | Owner or admin |

Values are injected as environment variables into agent commands, the terminal and the preview dev server, and masked as `***` in command output, terminal output, preview logs, artifacts and tool output.

## Integrations

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/integrations` | Connected apps for the current user (never includes tokens) |
| POST | `/api/integrations/github` | `{ token }`; verified against GitHub, stored encrypted |
| DELETE | `/api/integrations/:id` | Disconnect |

A connected GitHub token enables the agent's `github` tool (`list_issues`, `create_issue`,
`list_pull_requests`) for that user only. Set `ADNOVA_GITHUB_API_BASE` to point at GitHub Enterprise.

## Usage

`spendUncapped: true` means a keyed provider is enabled while `ADNOVA_SPEND_LIMIT_USD` is 0, so paid
inference has no ceiling. It is returned by `/api/auth/me` and `/api/admin/overview`.

`GET /api/usage` → `{ summary: { promptTokens, completionTokens, totalTokens, costUsd, runs, byModel, byDay, dailyTokenLimit, tokensToday }, budget: { limitUsd, source, periodStart, resetsAt, spentUsd, remainingUsd, usedPercent, level, projectedMonthEndUsd, dailyLimitUsd, spentTodayUsd, dailyRemainingUsd }, spendLimitUsd, spentUsd }`. `level` is `ok`, `warn` (80%), `critical` (95%) or `exhausted` (100%).

## Budgets

Monthly USD allotments are per user. An override wins over the plan's `monthly_budget_usd`; with
neither, only the instance-wide `ADNOVA_SPEND_LIMIT_USD` applies. Spend is summed from `usage_events`
for the current UTC month (or from the admin reset anchor). At 100% new runs are refused with 402 and
the message names the limit and reset date; a run that already started is allowed to finish.

| Method | Path | Notes |
| --- | --- | --- |
| PUT | `/api/admin/users/:id/budget` | `{ monthlyLimitUsd?, dailyLimitUsd? }` — positive sets that limit, `null`/`0` clears it; fields not sent are left alone |
| POST | `/api/admin/users/:id/budget/reset` | Starts a fresh spending window without changing the limit |

An optional daily burst limit (`dailyLimitUsd`) stacks on top of the monthly cap: it sums spend since
00:00 UTC and blocks the run whichever window is exhausted first, naming it in the message (the
daily one when both are). Setting a monthly override leaves the daily limit in place.

Every model call goes through the gateway, which resolves the caller's current allowance from
`userId` before contacting a provider — planning, sub-agents and any future tool share the same
check. A refused call is written to `budget_blocks` (`user_id`, window, model, limit, spend, time).

Admission is an atomic check-and-reserve per user: a run holds up to $0.50 of the unreserved
remaining allowance in `budget_reservations` until it finishes, so parallel runs cannot each spend
the same money. A refused run's message notes any allowance held by running agents. Reservations
older than six hours (a crashed process) stop counting. A run also stops itself as soon as the
spend it has produced crosses either limit, rather than only at the next start.

Both are admin-only and written to the audit log as `admin.budget_set` / `admin.budget_reset`; a reset
starts a fresh monthly window and does not touch the daily one. Both accept an optional `reason`
(≤500 chars) and record every change in `budget_history` with the previous and new limit, the actor
and the reason. `GET /api/admin/users/:id/budget/history` returns `{ email, events }` combining those
changes with blocked runs/calls (`window_kind`, spend, limit, run id, source) newest first.

Threshold crossings (80%, 95%, 100%) are recorded once per user, window and period in `budget_alerts`
when usage is recorded or a limit is set/lowered below existing spend, and `GET /api/admin/alerts` lists the 50 most recent with the account email.
The web client polls `/api/usage` for the global badge and shows one toast per threshold and period.
Admins also poll `/api/admin/alerts` from the app shell: the Admin tab shows a badge for the last
24 hours' alerts and each unseen alert id (persisted per admin in localStorage) produces one toast;
the first visit records the existing backlog without replaying it.

`GET /api/admin/overview` also returns `usage.recentBlocks` (the 10 newest refusals with account,
window, spend, limit, source, run/model id and time) and `usage.blockedLast24h`, so gateway blocks on
planning calls are visible in the same place as run-start refusals. It lists `unpricedModels` — enabled paid models whose calls are refused until priced, because they
would otherwise record $0. Set both prices (USD per 1M tokens, positive) with `PUT /api/admin/models/:id/price`
(`{ inputPerMTokens, outputPerMTokens }`, admin-only, audited as `admin.model_priced`); local models
are rejected. It also returns `usage.topSpenders` for the current UTC month: the five highest
accounts as `{ userId, email, costUsd, budgetLimitUsd, usedPercent }`, and `unpricedModels` as
`{ id, providerId, name, label }` (empty when every enabled paid model has a price).

## Preview

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/preview` | Current state, port, logs, error, `url` and `token` |
| POST | `/api/projects/:id/preview/start` | Starts the dev server; returns the running session if already up |
| POST | `/api/projects/:id/preview/stop` | Stops it |
| POST | `/api/projects/:id/preview/element` | `{ path, selector }` — cropped PNG (saved like other captures) plus the element's tag, text, rect and computed styles |
| * | `/api/projects/:id/preview/<path>` | Session/API-token authenticated proxy to the loopback dev server |
| * | `/api/projects/:id/preview/:token/<path>` | Capability proxy used by the sandboxed live-preview frame |

The authenticated proxy is for API clients and top-level browser requests. The tokenized proxy is
for the sandboxed iframe, whose opaque origin cannot send the app's session cookie. `preview.url`
returned by `GET /preview` and `POST /preview/start` contains the capability token, so treat that URL
as a secret and do not paste it into logs, chat or public pages.

`GET /api/projects/:id/preview` returns `{ preview: { url, token, ... } }`. The token is generated
when a preview session is created, is scoped to that project and preview run, and is accepted only
while the preview is running. `POST /preview/stop` revokes it, and the HTTP token route also rejects
it once the dev server exits. A later start/restart after a stop generates a different token; the
old HTTP URL returns `404`. On the HTTP token route, a token from project A is rejected with `404`
on project B.

Tokenized requests do not require a session cookie or CSRF header. They are loopback-proxied to the
registered dev-server port. Responses relayed from the dev server on either preview proxy route set
`Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`; the authenticated
alternative still checks the session or API token first. A valid tokenized `OPTIONS` preflight
returns `204` with `Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`,
`Access-Control-Allow-Headers: *` and `Access-Control-Max-Age: 600`; an invalid or revoked token
returns `404`.

Append `hmr` to `preview.url` to open the tokenized HMR WebSocket. It is checked before the
authenticated HMR fallback and needs no session cookie; without separate session or API-token
authentication, an old or foreign token fails the upgrade. If a valid app session or API token is
present, the upgrade can instead fall back to session/API-token authentication, which still
requires project membership or an administrator. The token's scope, rotation and revocation apply
to the tokenized path, not to that authenticated fallback. The proxy strips the incoming `Cookie`
and `Authorization` headers before forwarding, and presents a tokenized request to the dev server
as a loopback request rather than the app's origin.

Only registered preview ports are proxied; arbitrary URLs are never fetched on behalf of a client.
The agent's `preview` tool accepts `click`, `selector` and `type` to reproduce interaction bugs before
it captures and reads the console, and `baseline: "update"` to replace the stored screenshot baseline
for that route. Findings also include WCAG AA contrast failures, interactive elements below 24×24 px,
navigation/paint timings, and the percentage of sampled pixels that differ from the route's baseline;
a changed capture is added to the run's verification checks as `visual: <route>`, so the run is shown
as unverified.

Screenshots the agent captures with the `preview` tool are listed and served per project, and shown
in the live preview panel:

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/screenshots` | Newest first: `{ name, bytes, capturedAt, url }` |
| GET | `/api/projects/:id/screenshots/:name` | The PNG; project members only, odd names are refused |

## Advertising

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/ads?slot=sidebar` | `{ ad, enabled }`; returns `ad: null` unless `ADNOVA_ADS_ENABLED=1` |
| POST | `/api/ads/:id/click` | Records a click, returns `{ url }` |

## Administration (role: admin)

| Method | Path |
| --- | --- |
| GET | `/api/admin/overview` |
| GET | `/api/admin/users` → `{ users, selfId }` |
| POST | `/api/admin/users` `{ email, password, name?, role? }` → 201 `{ user }` |
| POST | `/api/admin/users/:id/role` `{ role }` |
| DELETE | `/api/admin/users/:id` — removes the account, its projects and workspace files |
| GET/POST | `/api/admin/campaigns` |
| PATCH | `/api/admin/campaigns/:id` `{ active }` |
| GET | `/api/admin/audit` |
| GET | `/api/admin/runs` |

## WebSocket

`GET /ws/terminal?projectId=…` (cookie or `?token=`), protocol:

```json
{ "type": "input", "data": "ls\r" }
{ "type": "output", "data": "…" }
{ "type": "exit", "code": 0 }
{ "type": "ready", "cwd": "/…/workspaces/prj_…" }
```

The shell runs inside the project workspace with a scrubbed environment.
