# AD NOVA AI CODER

A self-hosted AI coding environment by **AD NOVA**. Describe what you want built; a manager
agent plans it, specialist agents implement it with real tools, and you watch the running
application in an embedded live preview — using local models by default, with **no mandatory
subscription or API spend**.

> AD NOVA AI CODER is an independent product built and maintained by AD NOVA. It contains code
> derived from an Apache-2.0 licensed open-source codebase; the licence and the attribution it
> requires are kept in [LICENSE](LICENSE) and [NOTICE](NOTICE).

![Workspace](docs/screenshot-workspace.png)

## What is implemented

| Area | Status |
| --- | --- |
| Web IDE (projects, file tree, Monaco editor, tabs, diff, search, file upload, full project download) | Working |
| Integrated terminal (real PTY shell inside the workspace) | Working |
| Agent run loop with streaming output and 15 tools (files, patches, search, commands, git, preview capture, ask_user clarification, artifacts, project data library, GitHub) | Working |
| Manager + 11 specialist agent roles (12 total) | Working |
| Local model gateway (Ollama, OpenAI-compatible, Anthropic, deterministic test provider) | Working |
| Token accounting, cost estimation, spending cap (0 = uncapped once a provider has a key; 0 with no key blocks paid models), plus per-user monthly USD allotments set by admins (plan default with per-user override) enforced before each model call and at run start, an optional daily burst limit that stacks with the monthly cap, the budget enforced centrally in the gateway for every paid model call (planning included) with refusals recorded, atomic per-run reservations so parallel runs cannot claim the same allowance, a mid-run stop when a run's spend crosses its limit, a soft landing that switches paid calls to a free local model at 95% (configurable with `ADNOVA_BUDGET_SOFT_LIMIT_PERCENT`) instead of killing the run, a recent-block list with a 24h count in the admin overview, a per-user budget history (before/after, actor, reason, blocked runs) shown as an admin timeline, admin-set per-model prices, with calls to enabled paid models that still lack a price refused by name, a global in-app budget badge and deduped threshold toasts, admin alerts at 80/95/100%, in-app warnings at 80% and 95% with a projected month-end figure, and a top-spenders list in the admin overview | Working |
| Live preview: starts the project's dev server and proxies it on an isolated loopback port, forwarding HTTP and dev-server WebSocket upgrades; agent captures can click and type, report WCAG contrast, 24 px tap-target and load-timing problems, and compare against per-route screenshot baselines; the element picker sends a selector, computed styles and a cropped capture to the chat, and the next agent prompt receives them | Working — static sites and real dev servers (Vite 5 verified end to end); HMR socket forwarding tested with an echo server; picker verified with headless Chromium; browser-side audits and click/type remain untested |
| Git: init, status, diff, log, branch, commit, revert; the Git panel links to the GitHub account connection | Working |
| Accounts, sessions, API tokens, roles, admin user management, audit log, rate limiting, CSRF | Working |
| Project data library: agent-written, uploaded, explorer-saved or chat-attached documents and tables with a viewer, agent list/read access, individual or all-artifacts Markdown download, and delete | Working |
| Automatic verification: the project's typecheck, test and build checks run after edits, with a Verified/Unverified badge on the run | Working |
| Workspace memory: a per-project `AGENT_MEMORY.md` records done work, remaining work and decisions, is injected into every run, and is updated automatically from each run's subtasks plus the agent's `remember` tool | Working |
| Change review and restore: a run's cumulative diff can be kept or reverted per hunk, or the whole run undone from its checkpoint | Working — the checkpoint snapshots text files when the run starts; edits land during the run so verification checks real files, rejected hunks are restored afterwards, and Restore puts every file back to the checkpoint |
| Project secrets: encrypted per-project values injected into agent commands, the terminal and the preview, redacted from logs and tool output | Working |
| Schema migrations: forward-only, versioned with `PRAGMA user_version` | Working |
| Plan limits: per-plan daily token quota and model allow-list enforced when a run starts | Working |
| Integrations: per-user GitHub token (verified, encrypted) with agent issue/PR tools | Working |
| Approval gates for destructive commands and overwrites | Working |
| Usage dashboard, plan/subscription tables, advertising infrastructure (disabled by default) | Working |
| `adnova` CLI | Working |
| Desktop shell (Electron) | Verified headlessly under Xvfb: window opens, registration/login works, project dashboard renders (see [INSTALLATION](INSTALLATION.md)); installers not built in this environment |
| Docker deployment | Files provided; image build not executed here (see [DEPLOYMENT](DEPLOYMENT.md)) |

## Quick start (from source)

Requirements: **Bun ≥ 1.1** (tested on 1.4.5), git, and optionally `ripgrep`, `util-linux` and
Ollama. On Linux the agent runs commands in `bash` inside the project workspace; install
`build-essential`, `python3` and Node.js too if you want generated projects to build and preview.

```bash
bun install
cp .env.example .env          # adjust ports/URLs if needed
bun run build:web             # required: the server serves web/dist
bun run server                # http://localhost:4310
```

Open `http://localhost:4310`, create the first account (it becomes the administrator), then
create a project. For the built client the server serves `web/dist`; for frontend development
run `bun run dev` (Vite on port 5273, proxying `/api` and `/ws` to the server).

### Connect local models (free)

```bash
# on the machine that has the GPU
OLLAMA_HOST=0.0.0.0 ollama serve
ollama pull qwen2.5-coder:7b
```

Point the provider at it from **Settings → Model providers** (or set `OLLAMA_URL`), press
**Test**, then choose the model in the agent panel. Model capabilities and hardware guidance are
in [MODEL_PROVIDERS.md](MODEL_PROVIDERS.md).

## CLI

```bash
bun run cli -- help
adnova login --url http://127.0.0.1:4310 --token adnova_xxx   # token from Settings → API tokens
adnova projects
adnova models
adnova run prj_123 "Add rate limiting to the API and run the tests"
adnova doctor
```

The CLI uses the same HTTP API and permission model as the web and desktop clients.

## How a run works

1. You send a task from the agent panel (or `adnova run`).
2. The **manager** agent returns a plan: a short list of subtasks with roles.
3. Subtasks run through the agent loop: model → tool calls → results → repeat (max 12 steps).
   Write-capable agents are serialised; read-only agents may run in parallel.
4. Every tool call and result is streamed to the UI and persisted, so you can see exactly what
   happened and what it cost.
5. After a batch of edits the run executes every check the project declares — `typecheck`, then
   `test`, then `build` — and feeds failures back to the model. The run only reports success once
   they all pass, and the agent panel shows a Verified or Unverified badge for the run.
6. Risky actions (file deletion, overwrites, `git push`, `rm -rf`, SQL drops, deployments) pause
   the run until you approve them.

## Workspace memory

Every project keeps an `AGENT_MEMORY.md` at its root. It has four sections: **Done** (work that
must not be repeated), **Next** (work that still needs doing), **Decisions** (durable choices and
constraints), and a **Run log**. The file is injected into every run and into the manager's plan.

It updates itself: each finished run adds its successful subtasks to Done, its failed, cancelled or
unstarted subtasks to Next, and one line to the run log. Agents can also call the `remember` tool
to add items explicitly. Because it lives in the workspace, it is visible in the Explorer, can be
edited by you, and is included in backups; delete it to reset the project's memory.

## Safety defaults

- Provider keys and project secrets are encrypted at rest with AES-256-GCM. Project secrets are
  injected as environment variables and replaced with `***` in command output, terminal streams,
  preview logs, artifacts and model-visible tool output.
- Command execution is confined to the project workspace, with a scrubbed environment and
  `prlimit` caps; a Docker sandbox mode is available for multi-tenant deployments.
- Path traversal, secret-looking file content and host-damaging commands are refused.
- A provider key makes its paid models available. With `ADNOVA_SPEND_LIMIT_USD=0` there is no
  spending cap; Settings and the admin overview say so plainly.
- Advertising is off; when enabled it is isolated from project content and never receives code.

Read [SECURITY.md](SECURITY.md) before exposing an instance to the internet.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — components, data model and design decisions
- [INSTALLATION.md](INSTALLATION.md) — local, desktop and server installation
- [DEVELOPMENT.md](DEVELOPMENT.md) — repository layout, tests and conventions
- [preview-picker-testing.md](docs/preview-picker-testing.md) — self-contained Chromium setup and picker retest runbook
- [DEPLOYMENT.md](DEPLOYMENT.md) — Docker, reverse proxy, TLS, Proxmox, backups
- [MODEL_PROVIDERS.md](MODEL_PROVIDERS.md) — Ollama, OpenAI-compatible and Anthropic setup
- [API.md](API.md) — HTTP endpoints and the agent event protocol
- [SECURITY.md](SECURITY.md) — threat model, controls and hardening
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — common failures and fixes
- [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) — what is complete, untested or missing
- [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md)

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). AD NOVA code is Copyright 2026
AD NOVA; third-party attribution is recorded in NOTICE.
