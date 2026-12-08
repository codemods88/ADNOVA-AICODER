# Development

## Layout

```
├── core/src/            # gateway, providers, agent runtime, tools, policy (no HTTP/DB)
│   ├── providers.ts     # OpenAI-compatible, Ollama, Anthropic, deterministic
│   ├── gateway.ts       # retries, fallback, context + spend enforcement, usage
│   ├── tools.ts         # filesystem/shell/git tools with approval gating
│   ├── safety.ts        # path confinement, command policy, secret detection
│   └── agents/          # roles, runtime loop, orchestrator
├── server/src/          # Bun HTTP + WebSocket server
│   ├── index.ts         # wiring, static serving, terminal upgrade
│   ├── routes.ts        # REST API
│   ├── db.ts            # SQLite schema + query helpers
│   ├── auth.ts          # Argon2id, sessions, API tokens
│   ├── workspace.ts     # templates, confinement, resource-capped exec
│   ├── preview.ts       # dev-server detection, loopback proxy
│   ├── terminal.ts      # PTY sessions
│   ├── git.ts, usage.ts, http.ts, app.ts
├── web/src/             # React client (Vite, Monaco, xterm)
├── cli/src/index.ts     # adnova CLI
├── desktop/             # Electron main/preload + builder config
├── tests/               # bun:test suites
└── scripts/             # demo seed, CLI build, self-contained test Chromium
```

## Commands

```bash
bun install                # install workspace dependencies
bun run server             # API server (port 4310)
bun run dev                # Vite dev server (port 5273)
bun run build:web          # production client build
bun run typecheck          # tsc --noEmit across core, server, cli, tests, web
bun test tests             # full suite
bun test tests/gateway.test.ts -t "streams"   # single test
bun run cli -- doctor      # CLI smoke test against a running server
bun scripts/setup-test-chromium.ts   # browser setup for preview-picker testing
```

See [preview-picker-testing.md](docs/preview-picker-testing.md) for the full
headless Chromium setup and picker retest runbook.

## Conventions

- TypeScript everywhere, `strict`, ES modules, Bun APIs (`Bun.serve`, `Bun.spawn`,
  `bun:sqlite`, `Bun.password`).
- `core/` must stay free of HTTP and database concerns so the CLI and desktop can reuse it.
- Every filesystem path goes through `resolveInside`; every shell command through
  `classifyCommand`. Do not add a code path that bypasses either.
- Provider adapters only translate wire formats. Retries, fallbacks, cost and limits live in
  `gateway.ts`.
- Tool names and schemas are part of the model contract: changing them requires updating the
  role prompts and the tests that assert tool-call assembly.
- No secrets in code, fixtures or logs. Tests must not require an API key or a GPU.

## Testing strategy

| Suite | What it proves |
| --- | --- |
| `tests/safety.test.ts` | Traversal handling, command classification, secret detection, env scrubbing |
| `tests/gateway.test.ts` | Real SSE streaming against a fake OpenAI server, tool-call assembly, retry, fallback, spend cap, context overflow, Ollama NDJSON adapter |
| `tests/tools.test.ts` | File read/write/replace/list/search/delete, approval gates, traversal and secret refusal, shell exit codes, git through the tool boundary |
| `tests/agent.test.ts` | Agent loop with tool calls, approval pause/resume, denial, cancellation, provider failure, orchestration plan and sequential writes |
| `tests/api.test.ts` | Full HTTP surface: registration/login/CSRF/sessions/token auth, project and file CRUD, stale-write conflict, path traversal, git commit, agent run end to end, preview start + proxy, cross-user isolation, admin authorization, static serving |

The API suite starts the real server as a child process against a temporary SQLite database and
uses `ADNOVA_MOCK_PROVIDER=1`, so it exercises routing, storage, git and previews for real without
spending money.

## Adding a provider

1. Implement the `Provider` interface in `core/src/providers.ts` (stream chunks, `listModels`,
   `health`).
2. Register it in `buildProvider()` and, if it needs seeded defaults, in
   `core/src/config.ts`.
3. Add pricing/context defaults to `KNOWN_PRICES` so paid models are never mistaken for free.
4. Add adapter tests against a fake HTTP server.

## Adding an agent role

1. Add the role and its system prompt to `core/src/agents/roles.ts`.
2. List it in the manager prompt's allowed roles.
3. Declare `writesFiles` correctly: `true` forces sequential execution.
4. Add a test if the role introduces new tool usage.

## Debugging a run

- The UI's Activity tab shows each tool call and result with timestamps.
- Events are persisted: `SELECT type, payload_json FROM agent_events WHERE run_id = ?`.
- `bun run cli -- run <projectId> "task"` streams the same events in a terminal.
- Set `ADNOVA_SANDBOX=docker` to isolate commands further when testing untrusted code.

## Commit hygiene

- Update `DEVELOPMENT_STATUS.md` whenever a limitation changes.
- Do not commit `.env`, `.adnova/`, `node_modules`, `web/dist` or `desktop/release`.
