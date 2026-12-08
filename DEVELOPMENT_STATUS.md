# Development status

Updated: 2026-12-07 · Version 0.1.0 · Branch `ad-nova-development`

This file records what is genuinely complete, what was tested, and what is missing. It is the
honest counterpart to the README and takes precedence if the two disagree.

## Acceptance criteria

| # | Criterion | Status | Evidence / gap |
| --- | --- | --- | --- |
| A | Working branded desktop application | **Partial — shell verified, installers not built** | Electron 33.2.1 installed; the shell ran under Xvfb, opened its window, started its bundled Bun server, rendered the client and completed registration plus a dashboard load (screenshots captured). Linux/Windows/macOS installers were **not built** (no macOS/Windows runner). CI workflow provided. |
| B | Working branded web application | **Complete** | Built client served by the server; exercised in a real browser: login, project dashboard, IDE, Monaco, terminal, agent run, live preview, settings. |
| C | Functional AI coding agent | **Complete** | Agent loop with 15 tools (files, `apply_patch`, search, commands, git, preview capture, `ask_user` clarification, artifacts, project data library, GitHub), streaming, approvals, pause/resume/cancel; verified against fake OpenAI/Ollama servers and the deterministic provider, plus an end-to-end HTTP run. Not yet exercised against a live local model in this environment (no Ollama/GPU here). |
| D | Local Ollama integration | **Complete (code + tests), unverified on hardware** | Native `/api/chat` NDJSON adapter, model listing, health, context limits. Adapter tested against a fake Ollama server. No Ollama installation or GPU exists in this build environment, so no real inference was measured. |
| E | Cloud model integration through configurable providers | **Complete (code + tests), unverified live** | OpenAI-compatible and Anthropic adapters, admin UI and API, encrypted keys. OpenAI-compatible path tested against a fake streaming server; Anthropic path not tested against a live account and has no automated test. |
| F | Multi-agent orchestration | **Complete** | Manager planning (with deterministic fallback), 11 specialists, parallel read-only tasks, sequential writers, conflict protection, progress events, cancellation. |
| G | Working integrated terminal | **Complete** | WebSocket + PTY (`script`), real shell in the workspace, verified in browser and via the API tests. Resize/job control depend on the PTY backend. |
| H | Working code editor | **Complete** | Monaco bundled locally, tabs, dirty state, save with conflict detection, diff viewer, language detection. |
| I | Real-time development preview | **Complete with one gap** | Static projects and real dev servers both verified. A Vite 5 project (`vite --host 0.0.0.0`, which ignores `PORT`) was started, its announced port 5173 detected, and its app rendered inside the IDE. Automated tests cover Node servers honouring `PORT`, servers that choose their own port, absolute-URL rewriting, query strings and fast failure. Dev-server WebSocket upgrades (HMR) are forwarded through the preview proxy and covered by a test that upgrades through it to an echo server; a live Vite/Next HMR session was not observed in a browser. |
| J | Secure project execution | **Partial** | Path confinement, command policy, approvals, env scrubbing, `prlimit` caps, secret-looking content refusal. Per-project secrets are encrypted at rest, injected into commands, the terminal and the preview, and redacted from command output, terminal streams, preview logs, artifacts and tool output. Docker sandbox mode is implemented but **not verified** (no Docker daemon). Local mode is not a security boundary against a determined host-level attacker. |
| K | Git integration | **Complete** | Init/status/diff/log/branch/commit/revert through the UI and API; push deliberately excluded from the API and approval-gated at the agent level. |
| L | Usage and cost tracking | **Complete** | Per-run token accounting, cost estimation, per-user/model/day summaries, spend cap enforcement, plan limits (per-plan daily token quota and model allow-list, enforced when a run starts), admin overview. |
| M | Automated tests | **Complete** | 162 tests across 17 suites, all passing; includes a real-server HTTP suite, schema-migration tests, a preview WebSocket-upgrade test, and a preview-capture test against a scripted DevTools endpoint. |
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
| 8. Testing | Typecheck, 162 tests, production build, browser verification, security review pass. |
| 9. Release | Docker files, systemd/proxy/Proxmox docs, backup script, changelog, remaining-blockers list. |

## Verified during this build

Commands actually run (Bun 1.4.5, Ubuntu 24.04, 3 GB RAM):

- `bun install` — 405 packages, workspace linked.
- `tsc --noEmit -p tsconfig.json` — clean.
- `bun test tests` — **162 pass, 0 fail** across 17 suites, including admin, agent, API, browser
  capture, budget, gateway, migrations, preview, safety, secrets and tools.
- `bun run build:web` — production build succeeded (Monaco 3.3 MB chunk, 857 kB gzipped).
- Server run with the built client on port 3000; demo account and project seeded; agent run
  completed; static preview started and rendered inside the IDE iframe (browser screenshot
  captured).
- `adnova doctor`-equivalent checks exercised through provider health endpoints.
- **Dev-server preview:** a real Vite 5.4 project was created in a workspace, `bun install` run,
  preview started (`bun run dev`), port 5173 detected from Vite's ANSI-coloured banner, and the app
  rendered inside the IDE iframe (screenshot captured). Proxy rewrote Vite's root-absolute asset
  URLs so `/@vite/client` and `/main.js` load through `/api/projects/:id/preview/`.
- **Feature work after the first release:** automated verification now runs every declared
  `typecheck`, `test` and `build` check and reports a Verified/Unverified run badge; per-project
  secrets are encrypted, injected and redacted; the agent can capture the preview through headless
  Chrome's DevTools protocol; administrators can add and delete model providers; a failed specialist
  task hands off once to a debugging agent and the run can recover automatically; a parallel batch
  finishes before a writing handoff starts; a failed run can also be retried on another model from the
  agent panel; the manager task closes with the run. The
  first four and the automatic handoff are covered by the suites above; the retry button was
  exercised in the browser. The preview-capture client was tested against a scripted DevTools
  endpoint, because no Chromium is installed in this environment.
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
6. **Live preview hot reload.** WebSocket upgrades are forwarded and an echo server proves the
   proxy bridge works, but a real Vite/Next HMR session was not observed in a browser. A production
   build (`vite build`) and Next.js previews were not exercised here.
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
- The Verified/Unverified badge comes from the live event stream; it is not stored on `agent_runs`,
  so reopening a project does not show it again (the persisted message still ends with the checks).
- Redaction masks exact secret values only; a value a command re-encodes (base64, URL encoding) is
  not caught. Docker sandbox mode passes secrets as `docker run -e` arguments on the host.
- The budget soft landing switches to a free model only when one is configured with tool support; it does not ask for overspend confirmation, does not surface a dedicated "switched to free model" notice, and the runtime's mid-run 100% check can still stop a run whose single call jumps past the cap before another gateway call can downgrade. The threshold is global (`ADNOVA_BUDGET_SOFT_LIMIT_PERCENT`), not per user or plan.
- Model prices for enabled paid providers can be edited per model. A paid model with no input or output price is listed for admins and refused at call time with its id in the error, so it cannot record $0 silently; local models are exempt. Prices live in `providers.models_json`, so deleting and re-adding a provider without keeping its model list loses them, and the refusal is only enforced when calls go through the gateway.
- Budget admission reserves a fixed $0.50 slice per run against the unreserved remainder (so at most a few cents per run can be committed beyond the cap by in-flight work), and the reservation check is one SQLite transaction inside this server process; multiple server processes sharing the same database file are not serialized with `BEGIN IMMEDIATE`. Mid-run stops happen after each model call, not by aborting a stream mid-token. Budgets are enforced inside the gateway for every call that passes a `userId` (planning included) and refusals are recorded in `budget_blocks`; there are no embeddings yet, and any future paid path must call the gateway to inherit the check. The reset anchor is a simple timestamp (spend before it stops counting) and the global spend cap still applies on top.
- Preview accessibility and performance findings are heuristics computed in the page: contrast uses the nearest non-transparent ancestor background (not gradients or images), tap targets use 24×24 px without WCAG's inline-text exceptions, and LCP is only present when the browser exposes a buffered entry. Screenshot baselines are one PNG per project route under the data dir, auto-created on first capture; any later visual change marks the run unverified (including intended ones until `baseline: "update"`), and the comparison samples a 64×64 grid with a 12/255 channel tolerance so small text or colour shifts can be missed.
- Preview click/type replay is only covered down to the tool and host boundary: CDP input dispatch has not been exercised against a real Chromium. The element picker's in-frame selection and cropped capture are verified against headless Chromium; picked styles are added to the next run's context and the crop is attached when the selected model supports vision. Text-only models receive the selector and computed styles without pixels.
- Change review is post-hoc: a run's edits land on disk while it works (so verification checks real files) and rejecting a hunk restores the checkpointed content afterwards, which can make the run's Verified badge stale. Checkpoints copy text files only (binary and files over 512 KB are skipped, dependencies/build output excluded, 2,000-file limit) and are pruned after 7 days. Restore is whole-tree: it also discards changes made by runs after the checkpointed one, and cannot remove binary or oversized files the run added.
- Anthropic tool-result batching assumes one result per message.

## Remaining work, in priority order

1. Persist run verification on `agent_runs` so the Verified/Unverified badge survives a reload.
2. Build and exercise the desktop installers in CI; bundle a Bun binary so the desktop app does
   not depend on a preinstalled runtime.
3. Verify the Docker sandbox on a host with Docker; make it the default for public multi-tenant
   instances.
4. Add PostgreSQL support and a shared rate-limit/queue store for multi-node deployments.
5. Test a real Ollama deployment (including the Tesla M10) and publish measured token rates and
   recommended models, including a 14B split-across-GPUs configuration.
6. Add an automated Anthropic adapter test and live smoke test.
7. Exercise live Vite and Next.js HMR in a browser (WebSocket upgrades are already forwarded).
8. MFA/SSO, password reset, and email verification if the instance is opened beyond a trusted team.
9. Consent management and a privacy notice before enabling advertising for real users.
10. Expansion of the test suite: browser end-to-end (Playwright), concurrency and load tests, and
    a preview capture against a real Chromium instead of the scripted DevTools endpoint.

## Publishing

The project is hosted at **https://github.com/codemods88/ADNOVA-AICODER**; `origin/main` is the
published tree. Development happens on `ad-nova-development`, and each change is pushed to `main`:

```bash
git -c credential.helper=… push origin HEAD:main
```

so `main` and the local development branch advance together. The local `main` ref is only a
convenience pointer and can lag behind `origin/main`; the `release-snapshot` branch from the
earlier snapshot-only publish is no longer updated and can be deleted.

The fine-grained token used for these pushes lacks the `workflow` scope, so a commit that adds or
changes `.github/workflows/*` is rejected. Existing workflow files stay as they are; changing them
needs a token with the Workflows permission. Upstream's commit history is preserved in the local
clone, and nothing is pushed to the upstream repository.
