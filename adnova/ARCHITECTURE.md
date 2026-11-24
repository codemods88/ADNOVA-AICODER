# Architecture

## 1. Component inventory and reuse decisions

The upstream repository (`CodebuffAI/freebuff`, Apache-2.0) is a **public mirror** of a larger
private source tree. Its `CONTRIBUTING.md` states that the private repository is the source of
truth and that backend, database, billing and deployment code is not published. Concretely, what
exists upstream — and what does not — determines what could be reused:

| Upstream component | Present upstream? | Classification | Decision |
| --- | --- | --- | --- |
| TUI CLI (`cli/`, OpenTUI + React) | Yes | Reuse unchanged (not branded) | Left intact under its own licence; it depends on Freebuff's hosted model backend and cannot serve an independent product, so `adnova` is a separate CLI. |
| SDK (`sdk/`) | Yes | Reuse unchanged (as reference) | Kept for Apache-2.0 attribution and future interop; not wired to our gateway because it authenticates against Codebuff's service. |
| Agent definitions (`agents/`) and runtime (`packages/agent-runtime/`) | Yes | Reference | Prompt patterns studied; our runtime is a compact, provider-neutral implementation so it can run against Ollama with no vendor service. |
| LLM provider shims (`packages/llm-providers/`) | Yes (AI-SDK based) | Reference | Our gateway implements OpenAI-compatible, Ollama-native and Anthropic adapters directly, with retries, fallback and cost accounting. |
| Desktop application | **No** | Build new | Electron shell (`desktop/`) around the shared web client plus a local server supervisor. |
| Web application | **No** (private) | Build new | React + Vite + Monaco + xterm client (`web/`) and Bun HTTP/WS server (`server/`). |
| Auth, projects, sandbox, previews, database, billing | **No** (private) | Build new | Implemented in `server/` and `core/`. |
| Advertising (`assets/ads/`) | Partial (assets only) | Build new | Campaign tables and endpoints, disabled by default. |

Nothing was deleted or rewritten upstream: the fork keeps the full 13,483-commit history on
`ad-nova-development`, and the new platform lives in `adnova/` as a self-contained workspace.

## 2. Runtime topology

```
                    ┌──────────────────────────────┐
  Browser ─────────▶│  Bun HTTP + WebSocket server │
  Desktop (Electron)│  server/src/index.ts         │
  CLI (adnova) ────▶│  /api/*  /ws/terminal        │
                    └───────┬───────────┬──────────┘
                            │           │
             ┌──────────────▼──┐   ┌────▼──────────────┐
             │ AgentOrchestr.  │   │ WorkspaceManager  │
             │ manager+11 roles│   │ per-project dirs  │
             └──────┬──────────┘   └────┬──────────────┘
                    │                   │
             ┌──────▼──────┐      ┌─────▼───────┐   ┌────────────────┐
             │ ModelGateway│      │ TerminalMgr │   │ PreviewManager │
             │ providers   │      │ PTY shells  │   │ dev server +   │
             │ retry/cost  │      └─────────────┘   │ loopback proxy │
             └──────┬──────┘                        └────────────────┘
        Ollama / OpenAI-compatible / Anthropic / deterministic
                    │
             ┌──────▼──────┐     ┌──────────────┐
             │ SQLite (WAL)│     │ SecretBox    │
             │ 16 tables   │     │ AES-256-GCM  │
             └─────────────┘     └──────────────┘
```

### Packages

| Path | Responsibility |
| --- | --- |
| `core/` | Model gateway, provider adapters, agent runtime, orchestrator, tool registry, path/command policy, environment config. No HTTP, no database. |
| `server/` | HTTP API, WebSocket terminal, SQLite store, auth, workspaces, git, previews, usage ledger, advertising, admin. |
| `web/` | React client: auth, projects, IDE, agent panel, preview, settings, admin. Shared with the desktop shell. |
| `cli/` | `adnova` command line client. |
| `desktop/` | Electron main/preload, installer configuration. |
| `tests/` | Unit and end-to-end suites (58 tests). |

## 3. Model gateway

- **Registry**: providers and models are rows in SQLite; API keys are encrypted with
  AES-256-GCM using `ADNOVA_SECRET_KEY` or a generated 0600 key file.
- **Selection**: a model id is `provider:model`. Local models default first so a fresh install
  never spends money.
- **Streaming**: every adapter yields `{delta, toolCalls, usage}` chunks; the gateway aggregates
  usage and cost.
- **Resilience**: transient failures retry with exponential backoff (default 2 retries);
  refused/unresolvable connections fail fast; a per-model fallback chain is tried next
  (Ollama models fall back to other installed Ollama models).
- **Limits**: context-window check before the call; hard spend cap enforced before any paid
  call; per-user daily token allowance from the active plan.
- **Health**: cached provider probes exposed to the UI and `adnova doctor`.

## 4. Agent runtime and orchestration

`AgentRun` is a single-role loop: system prompt from `roles.ts`, user task plus project context,
up to 12 model turns, tool calls executed through `ToolRegistry`, results fed back as `tool`
messages. It supports pause/resume/cancel and interactive approvals via `EventBus`.

`AgentOrchestrator` asks the manager for a JSON plan (falling back to one coding task if the
model's output is not usable), then runs read-only subtasks in parallel and write-capable
subtasks strictly sequentially. That invariant — only one writer at a time — is what prevents
two agents from editing the same file concurrently; `ToolRegistry` additionally serialises writes
per resolved path.

Events are published under the parent run id (with a `taskId`) so clients see sub-agent text and
tools in one stream. Clippings are persisted to `agent_events` and replayed to late subscribers.

## 5. Execution isolation

- Every path passes through `resolveInside()`; traversal, null bytes and symlink-free escapes are
  rejected. Uploads are size-capped and sanitised.
- Commands run with a scrubbed environment (`SAFE_ENV_KEYS`), a project-scoped working directory
  and `prlimit` caps (2 GiB address space, 512 processes, 600 s CPU). Output is capped at 512 KB.
- `ADNOVA_SANDBOX=docker` runs each command in `--network none`, memory/CPU/pids-limited
  container with only the workspace mounted. This is implemented but **not verified** in this
  environment (no Docker daemon); see DEVELOPMENT_STATUS.md.
- The Docker socket is never mounted into a session, and no host path outside the workspace is
  reachable through the API.

## 6. Data model (SQLite, WAL)

`users`, `auth_sessions`, `api_tokens`, `projects`, `project_members`, `conversations`,
`messages`, `agent_runs`, `agent_events`, `tasks`, `providers`, `usage_events`, `plans`,
`subscriptions`, `ad_campaigns`, `ad_events`, `audit_logs`, `preview_sessions`,
`project_activity`, `settings`.

**PostgreSQL deviation:** the directive specified PostgreSQL. This release ships SQLite
(`bun:sqlite`) because it makes self-hosting zero-configuration and keeps the whole platform in
one process. All queries are parameterised and confined to `server/src/db.ts`, and the schema is
written in portable SQL so a PostgreSQL driver can replace it without touching call sites. This
is recorded as incomplete work in DEVELOPMENT_STATUS.md.

**Redis deviation:** background work is a small in-process queue plus an in-memory event bus.
Redis is not required for a single-node deployment; a multi-node deployment will need a shared
queue, which is also listed as incomplete.

## 7. Live preview

`PreviewManager` detects the project type: a `dev`/`start` script (via the repo's package
manager) or static files (served by an in-process Bun server). It allocates a free loopback port,
starts the process with `PORT`/`HOST` set, waits for an HTTP response, and stores logs for the UI.
The client iframe points at `/api/projects/:id/preview/`, which the authenticated server proxies
to `127.0.0.1:<port>`; the port itself is never published. WebSocket HMR through the proxy is not
implemented, so the panel offers an explicit refresh.

## 8. Desktop and web sharing

Both clients load the same built React app and talk to the same API. The Electron shell starts a
local server when Bun is available (or uses `ADNOVA_URL`), then opens a sandboxed
`BrowserWindow` with `contextIsolation` and no node integration. This keeps one design system,
one agent runtime and one permission model across both products.

## 9. Deliberate non-goals

- No billing provider integration: plans and usage are recorded, but no payment processor is
  configured and no money can be charged.
- No advertising network integration: only the internal campaign/impression/click pipeline exists,
  disabled by default.
- No telemetry: the server makes no outbound calls except to configured model providers.
