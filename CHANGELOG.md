# Changelog

All notable changes to AD NOVA AI CODER. The format follows Keep a Changelog; versions use
Semantic Versioning.

## [0.1.0] — 2026-11-24

First working release of the independent AD NOVA platform.

### Added

**Platform**
- Self-contained `adnova/` workspace (core, server, web, cli, desktop, tests) on the
  `ad-nova-development` branch with full upstream history.
- React + Vite client: registration, login, project dashboard, IDE, agent panel, live preview,
  settings, admin.
- Monaco editor with local worker bundling (no CDN), tabs, dirty tracking, Ctrl/Cmd+S save,
  optimistic-concurrency writes (409 on stale mtime) and a diff viewer.
- Integrated terminal over WebSocket with a PTY (`script`) and pipe fallback.
- Live preview: detects `dev`/`start` scripts or static files, allocates a loopback port, waits
  for readiness, captures logs, and proxies the app through the authenticated origin.
- Project templates (`empty`, `static-site`, `vite-react`, `node-api`), file tree, upload,
  download, tar.gz export, search, activity history and soft-delete to trash.
- Git: init, status, diff, log, branch/checkout, commit, revert.

**Model gateway**
- Providers: Ollama (native NDJSON), OpenAI-compatible (SSE), Anthropic (Messages streaming) and
  a deterministic test provider.
- Streaming with tool-call assembly, usage accounting, cost estimation, context-window checks,
  exponential-backoff retries, fallback chains, fast failure on refused connections and cached
  health probes.
- Hard spending cap defaulting to $0 with paid models refused until a budget is configured.
- Provider keys encrypted at rest (AES-256-GCM) with a generated 0600 key file or
  `ADNOVA_SECRET_KEY`.

**Agents**
- Twelve roles (manager, research, planning, architecture, frontend, backend, database, coding,
  testing, debugging, security, documentation) with prompts and write capability metadata.
- Agent loop with tool calls, pause/resume/cancel, interactive approvals, and events published
  under the parent run id so clients see sub-agent work.
- Orchestrator plans via the manager, runs read-only subtasks in parallel and write-capable
  subtasks sequentially, with per-path write locks.
- Tools: `list_files`, `read_file`, `write_file`, `replace_in_file`, `delete_file`, `search`,
  `run_command`, `git`.
- Workspace memory: each project keeps an `AGENT_MEMORY.md` with Done, Next, Decisions and a run
  log. It is injected into every run (and the manager's plan), updated from finished subtasks, and
  writable by the agent through the `remember` tool, so work is not repeated and pending work is
  not forgotten.

**Security**
- Argon2id passwords, hashed session tokens, API tokens with prefixes and revocation.
- CSRF double-submit plus origin checks on all cookie-authenticated mutations, including login
  and registration.
- Per-project authorization, run ownership checks, admin gating, rate limiting, audit log.
- Path confinement, command block/approve policy, secret-pattern write refusal, scrubbed
  environment, `prlimit` resource caps, optional Docker sandbox.
- Security headers and `no-store` on API responses.

**Business infrastructure**
- Usage ledger per user/project/run/model with daily charts, plan and subscription tables, daily
  token allowance enforcement.
- Advertising tables and endpoints (campaigns, impressions, clicks) disabled by default and
  isolated from project content.
- Admin dashboard: instance overview, users and roles, providers, campaigns, audit, recent runs.

**Operational**
- `adnova` CLI: `login`, `logout`, `whoami`, `projects`, `models`, `run`, `chat`, `serve`,
  `doctor`, `version`.
- Electron desktop shell with local server supervisor, native menu, sandboxed renderer and
  builder configuration for Linux/Windows/macOS.
- Dockerfile (multi-stage, unprivileged user, health check), Compose file, systemd unit, Caddy and
  nginx examples, Proxmox layout and a backup script.
- Documentation set: README, ARCHITECTURE, INSTALLATION, DEVELOPMENT, DEPLOYMENT, SECURITY, API,
  MODEL_PROVIDERS, TROUBLESHOOTING, CONTRIBUTING, DEVELOPMENT_STATUS.
- 58 automated tests covering safety policy, gateway streaming/retry/fallback/cost, tools and
  approvals, the agent loop, orchestration and the full HTTP API with a real server.

### Verified

- Desktop shell run headlessly (Xvfb, virtual display, no root): window, bundled server, client
  render, registration and dashboard load. Procedure and caveats in DEVELOPMENT_STATUS.md.
- Real Vite 5 project previewed end to end: dev script started, port detected from the server's
  own banner, module graph served through the authenticated proxy, app rendered in the IDE.

### Fixed during development

- Preview ignored dev servers that choose their own port: Vite and Next print the port they bound,
  which is now detected from their output (ANSI colour codes stripped) instead of assuming `PORT`
  was honoured.
- Preview showed a blank app for Vite/Next because root-absolute asset URLs escaped the preview
  prefix; text responses are now rewritten to stay under `/api/projects/:id/preview/`.
- A dev script that crashed made the preview wait the full 45-second readiness timeout; it now
  fails immediately with the process exit code and the captured log tail.
- Preview proxy dropped query strings.
- Router wildcard segments were treated as literals, so preview proxying returned 404.
- Optional trailing slashes made the preview state endpoint shadow the proxy; routing is now
  exact.
- Sub-agent events were published under child run ids and never reached clients.
- Registration and login lacked a CSRF token check (login-CSRF).
- Path violations surfaced as 500 instead of 400.
- An unreachable provider caused a multi-model retry storm; refused connections now fail fast.
- Default model selection preferred an Ollama model even when only the deterministic provider was
  configured.
- The server ignored `ADNOVA_WEB_DIST`, so the desktop shell could not choose its asset directory.
- The desktop shell pointed the server at `web` sources instead of `web/dist`, and the packaging
  config copied assets to a directory the server never looked in; dev and packaged runs now agree.

### Known gaps
See DEVELOPMENT_STATUS.md: PostgreSQL and Redis are not implemented (SQLite and in-process state
instead), Docker sandbox mode is unverified, desktop installers were not built in this environment,
preview WebSockets (HMR) are not proxied, no MFA/SSO/password reset and no live Anthropic test.
