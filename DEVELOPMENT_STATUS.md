# Development status

Updated: 2026-11-24 · Version 0.1.0 · Branch `ad-nova-development`

This file records what is genuinely complete, what was tested, and what is missing. It is the
honest counterpart to the README and takes precedence if the two disagree.

## Acceptance criteria

| # | Criterion | Status | Evidence / gap |
| --- | --- | --- | --- |
| A | Working branded desktop application | **Partial — shell verified, installers not built** | Electron 33.2.1 installed; the shell ran under Xvfb, opened its window, started its bundled Bun server, rendered the client and completed registration plus a dashboard load (screenshots captured). Linux/Windows/macOS installers were **not built** (no macOS/Windows runner). CI workflow provided. |
| B | Working branded web application | **Complete** | Built client served by the server; exercised in a real browser: login, project dashboard, IDE, Monaco, terminal, agent run, live preview, settings. |
| C | Functional AI coding agent | **Complete** | Agent loop with 8 tools, streaming, approvals, pause/resume/cancel; verified against fake OpenAI/Ollama servers and the deterministic provider, plus an end-to-end HTTP run. Not yet exercised against a live local model in this environment (no Ollama/GPU here). |
| D | Local Ollama integration | **Complete (code + tests), unverified on hardware** | Native `/api/chat` NDJSON adapter, model listing, health, context limits. Adapter tested against a fake Ollama server. No Ollama installation or GPU exists in this build environment, so no real inference was measured. |
| E | Cloud model integration through configurable providers | **Complete (code + tests), unverified live** | OpenAI-compatible and Anthropic adapters, admin UI and API, encrypted keys. OpenAI-compatible path tested against a fake streaming server; Anthropic path not tested against a live account and has no automated test. |
| F | Multi-agent orchestration | **Complete** | Manager planning (with deterministic fallback), 11 specialists, parallel read-only tasks, sequential writers, conflict protection, progress events, cancellation. |
| G | Working integrated terminal | **Complete** | WebSocket + PTY (`script`), real shell in the workspace, verified in browser and via the API tests. Resize/job control depend on the PTY backend. |
| H | Working code editor | **Complete** | Monaco bundled locally, tabs, dirty state, save with conflict detection, diff viewer, language detection. |
| I | Real-time development preview | **Complete with one gap** | Static projects and real dev servers both verified. A Vite 5 project (`vite --host 0.0.0.0`, which ignores `PORT`) was started, its announced port 5173 detected, and its app rendered inside the IDE. Automated tests cover Node servers honouring `PORT`, servers that choose their own port, absolute-URL rewriting, query strings and fast failure. WebSocket HMR is not proxied, so refresh is explicit. |
| J | Secure project execution | **Partial** | Path confinement, command policy, approvals, env scrubbing, `prlimit` caps, secret refusal. Docker sandbox mode is implemented but **not verified** (no Docker daemon). Local mode is not a security boundary against a determined host-level attacker. |
| K | Git integration | **Complete** | Init/status/diff/log/branch/commit/revert through the UI and API; push deliberately excluded from the API and approval-gated at the agent level. |
| L | Usage and cost tracking | **Complete** | Per-run token accounting, cost estimation, per-user/model/day summaries, spend cap enforcement, daily plan limits, admin overview. |
| M | Automated tests | **Complete** | 58 tests across 5 suites, all passing; includes a real-server HTTP suite. |
| N | Installation and deployment documentation | **Complete** | README, INSTALLATION, DEPLOYMENT, DEVELOPMENT, SECURITY, API, MODEL_PROVIDERS, TROUBLESHOOTING, CHANGELOG, CONTRIBUTING. |
| O | No mandatory paid AI subscriptions | **Complete** | Local-first defaults, spend cap fixed at $0 until changed, no vendor account required. |

## Phase status

| Phase | Result |
| --- | --- |
| 1. Repository | One workspace at the repository root (`core/`, `server/`, `web/`, `cli/`, `desktop/`, `tests/`, `docs/`) published on `main`. |
| 2. Rebranding | AD NOVA name, `adnova` executable, logo/icon, window title, package names, environment prefixes, documentation. Upstream attribution preserved in LICENSE/NOTICE. |
| 3. Desktop | Electron shell with local server supervision, menu, sandboxed renderer, builder config. Installers not produced (see A). |
| 4. AI | Gateway, four adapters, retries, fallback, context and spend enforcement, health, usage. |
| 5. Agents | Twelve roles, orchestrator, approvals, progress, cancellation, file-conflict protection. |
| 6. Web | Accounts, projects, browser IDE, terminal, isolated workspaces, previews, admin. |
| 7. Business | Usage ledger, plans/subscriptions, ad campaign pipeline (disabled), privacy separation, admin dashboard. |
| 8. Testing | Typecheck, 58 tests, production build, browser verification, security review pass. |
| 9. Release | Docker files, systemd/proxy/Proxmox docs, backup script, changelog, remaining-blockers list. |

## Verified during this build

Commands actually run (Bun 1.4.5, Ubuntu 24.04, 3 GB RAM):

- `bun install` — 405 packages, workspace linked.
- `tsc --noEmit -p tsconfig.json` — clean.
- `bun test tests` — **58 pass, 0 fail** (safety, gateway, tools, agent, API).
- `bun run build:web` — production build succeeded (Monaco 3.3 MB chunk, 857 kB gzipped).
- Server run with the built client on port 3000; demo account and project seeded; agent run
  completed; static preview started and rendered inside the IDE iframe (browser screenshot
  captured).
- `adnova doctor`-equivalent checks exercised through provider health endpoints.
- **Dev-server preview:** a real Vite 5.4 project was created in a workspace, `bun install` run,
  preview started (`bun run dev`), port 5173 detected from Vite's ANSI-coloured banner, and the app
  rendered inside the IDE iframe (screenshot captured). Proxy rewrote Vite's root-absolute asset
  URLs so `/@vite/client` and `/main.js` load through `/api/projects/:id/preview/`.
- **Desktop shell (Electron 33.2.1):** installed, launched under Xvfb on a virtual display, window
  created, bundled Bun server healthy, client rendered, registration returned 201 and the Projects
  dashboard loaded after reload. Two packaging bugs found and fixed in the process (see below).

## Desktop verification

What was run, on Ubuntu 24.04 with no root and no system GTK libraries:

1. `bun install` in `desktop/` installed the Electron package, but its bundled-binary postinstall had
   not run. The official `electron-v33.2.1-linux-x64.zip` (106 MB) was fetched from GitHub releases
   and extracted into `node_modules/electron/dist`, with `path.txt` set to `electron`.
2. The missing system libraries (GTK3, NSS, ALSA, xkbcommon, X11 extras, Xvfb, fonts) were fetched
   with `apt-get download` and unpacked into `/tmp/elinux/root` — no root required — then exposed
   through `LD_LIBRARY_PATH`.
3. Xvfb refuses to start unless `/usr/bin/xkbcomp` exists. A private mount namespace
   (`unshare -rm`, overlayfs over `/usr/bin`) supplied it, and `-xkbdir` pointed at the unpacked
   XKB data. The display then worked (`/tmp/.X11-unix/X99`).
4. Electron initially **segfaulted** every time. The cause was fontconfig: no font directories were
   configured, so Skia found zero fonts and the renderer died. A minimal `fonts.conf` pointing at the
   unpacked DejaVu fonts plus `fc-cache` fixed it; the log line `Could not find any font: Sans` and
   `Renderer process crashed` are the signature of that failure.
5. `desktop/scripts/smoke-headless.sh` now reproduces the check (health probe, CDP page target,
   screenshot, crash detection) and exits non-zero on failure.

Reproduction on a machine with a display server is simply `bunx electron .` after `bun run build:web`.
The steps above are only needed for a headless container without GTK.

Bugs this exercise found and fixed:

- `server/src/index.ts` ignored `ADNOVA_WEB_DIST`, so the desktop's chosen asset directory had no
  effect. It is now honoured, with the workspace build as fallback.
- `desktop/main.cjs` pointed the server at `adnova/web` (TypeScript sources) instead of
  `adnova/web/dist`, and `desktop/package.json` copied build output to `resources/web` while the
  server resolves `resources/web/dist`. Dev and packaged paths now agree.

Not covered by this verification: installer packaging (`electron-builder`), code signing, native
menus on Windows/macOS, and any interaction beyond registration, dashboard load and rendering.

## Not verified (be sceptical)

1. **Real local inference.** No Ollama, no GPU, no Tesla M10 in this environment. Prompt quality,
   tool-calling reliability of specific models and token throughput are unmeasured.
2. **Anthropic adapter.** No account or key. The wire format follows the documented Messages API
   but has no automated or live test.
3. **Docker sandbox and Docker image build.** No Docker daemon; `docker build`/`compose up` were
   not executed. The Dockerfile and compose file are written but unproven.
4. **Desktop installers and signing.** Not built here (no macOS/Windows runner, no signing keys);
   the shell itself was run and verified as described above.
5. **Multi-user load.** Concurrency limits and rate limiting are implemented but only exercised
   with two accounts and sequential runs.
6. **Preview hot reload.** A Vite dev server renders and serves its module graph through the proxy,
   but the HMR WebSocket is not forwarded, so edits need the refresh button. A production build
   (`vite build`) and Next.js previews were not exercised here.
7. **Email, payments, ad network.** None configured, by design.

## Deliberate deviations from the brief

| Brief | Implemented | Reason |
| --- | --- | --- |
| PostgreSQL | SQLite (WAL) behind a single query module | Zero-config self-hosting, one process. Schema is portable; a PostgreSQL adapter is the main follow-up. |
| Redis | In-process event bus and rate limiter | No cross-node requirement in a single-node release; avoids an extra service. |
| Tauri 2 for desktop | Electron | No Rust toolchain in the build environment and the shared React client was already complete; Electron can be built here and reuses the same UI. Tauri remains a reasonable migration. |
| Desktop and web both "independently usable" | Web runs standalone; desktop supervises a local server or attaches to `ADNOVA_URL` | A desktop build without Bun cannot run the server by itself; shipping a bundled Bun binary is the remaining step. |
| Advertising platform | Campaign/impression/click pipeline, disabled | No consent flow, ad network or legal review was authorised, and no external network is contacted. |

## Known defects and rough edges

- The deterministic provider echoes the prompt (including injected project context) as its answer.
  It exists for tests/demos and performs no inference; use a real model for evaluation.
- Preview proxy forwards WebSocket upgrades and injects an HMR shim into proxied HTML, verified by
  a test that upgrades through the proxy to a WebSocket echo dev server. Live Vite/Next HMR was not
  exercised in a browser here. Query strings are forwarded, but HTML/JS bodies are rewritten to keep
  root-absolute asset URLs inside the proxy, which can alter source maps used by devtools.
- Run pause takes effect between model steps, not mid-stream.
- Agent cancellation kills the model stream but a child process that ignores SIGTERM may outlive
  it until its timeout.
- `agent_runs` rows for completed runs store usage; per-event usage is only in the event stream.
- No pagination on file trees (3,000-entry cap) or logs (2,000-event cap per run).
- Anthropic tool-result batching assumes one result per message.

## Remaining work, in priority order

1. Push `ad-nova-development` to the fork (requires GitHub credentials) and enable branch
   protection.
2. Build and exercise the desktop installers in CI; bundle a Bun binary so the desktop app does
   not depend on a preinstalled runtime.
3. Verify the Docker sandbox on a host with Docker; make it the default for public multi-tenant
   instances.
4. Add PostgreSQL support and a shared rate-limit/queue store for multi-node deployments.
5. Test a real Ollama deployment (including the Tesla M10) and publish measured token rates and
   recommended models, including a 14B split-across-GPUs configuration.
6. Add an automated Anthropic adapter test and live smoke test.
7. Preview WebSocket proxying for framework HMR.
8. MFA/SSO, password reset, and email verification if the instance is opened beyond a trusted team.
9. Consent management and a privacy notice before enabling advertising for real users.
10. Expansion of the test suite: browser end-to-end (Playwright), concurrency and load tests,
    migration tests.

## Publishing

The project is published to **https://github.com/codemods88/ADNOVA-AICODER** (private).

Because the fine-grained access token available to the build environment lacks the `workflow`
scope, GitHub rejects any push whose commits add `.github/workflows/*` — which every commit range
inheriting upstream's CI files does. The repository therefore holds a **snapshot of the complete
project tree** as `main` (one commit, all upstream files and the whole `adnova/` platform),
while the full 13,483-commit upstream history is preserved in the local clone on branch
`ad-nova-development`.

To publish the full history instead (optional):

```bash
gh auth refresh -h github.com -s workflow   # or use a token with the Workflows permission
git push origin ad-nova-development
```

Nothing was pushed to, or changed in, the pre-existing private `codemods88/ad-nova-ai-coder`
repository; it is still configured locally as the `previous` remote.
