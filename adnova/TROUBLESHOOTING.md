# Troubleshooting

Start with:

```bash
bun run cli -- doctor
```

It reports server reachability, each provider's health, git/ripgrep availability and the Bun
version.

## Server

**`bun run server` exits immediately**
Read the first error line. Common causes: port already in use (`PORT=4311 bun run server`), or the
data directory is not writable (`ADNOVA_DATA_DIR=/var/lib/adnova` must be owned by the service
user). SQLite needs write access to the directory, not just the database file.

**`/` shows "The web client has not been built yet"**
Run `bun run build:web`. For live frontend work use `bun run dev` (port 5273) instead; Vite
proxies `/api` and `/ws` to `http://127.0.0.1:4310` (override with `ADNOVA_API_URL`).

**403 "Origin … is not allowed to perform this action"**
`ADNOVA_PUBLIC_URL` must exactly match the browser origin (scheme + host + port). Behind a proxy,
set it to the public URL and add extras to `ADNOVA_TRUSTED_ORIGINS`. Behind a port-forward or
reverse proxy that rewrites the host, keep `Host` intact.

**403 "CSRF token missing or invalid"**
The client fetches `/api/auth/csrf` on load and mirrors the cookie into `x-adnova-csrf`. If you
call the API yourself, do the same, or use a bearer token instead.

**Login succeeds but the app returns to the login screen**
The session cookie is `Secure` when `ADNOVA_PUBLIC_URL` starts with `https://`. Serving over plain
HTTP with an https public URL means the browser drops the cookie. Make the two match.

**`database is locked`**
Two server processes are sharing one SQLite file, or a long transaction holds the write lock. Run
one server per data directory. `busy_timeout` is 5 s, so transient contention resolves itself.

**Port 4310 is taken**
`PORT=4311 ADNOVA_PUBLIC_URL=http://localhost:4311 bun run server`.

## Models

**"cannot reach ollama at its configured URL"**
Ollama is not running or not bound to the interface you configured. Start it with
`OLLAMA_HOST=0.0.0.0:11434 ollama serve`, verify with `curl http://host:11434/api/version`, then
update the provider URL in Settings and press **Test**. Note that a refused connection fails fast
by design — the gateway does not retry a provider that is not there.

**Model replies but never calls tools**
Some models do not support tool calling or emit malformed JSON. Prefer
`qwen2.5-coder:7b/14b` or another instruction-tuned coder model. The UI shows the attempted tool
call in the Activity tab; a run that ends with prose only means the model never requested a tool.

**"Conversation needs ~N tokens but … has a 32768 token window"**
The task plus file context exceeded the model window. Reduce the task, raise `num_ctx` on the
Ollama model, or switch to a larger-context model. AD NOVA refuses rather than silently
truncating.

**"Spending limit reached" / "paid model and the spending limit is £0"**
By design. Set `ADNOVA_SPEND_LIMIT_USD` to a real budget, or use a local model. Check
`/api/usage` for accumulated spend.

**Runs are very slow**
On a Tesla M10, confirm GPU offload with `ollama ps` (`100% GPU`) and `nvidia-smi`. If it shows CPU
or partial offload, the model does not fit; try a 7B model, `OLLAMA_NUM_PARALLEL=1`, and the
`OLLAMA_SCHED_SPREAD=1` setting for multi-GPU splitting. Record `ollama run --verbose` eval rates
before changing other variables.

## Agent behaviour

**A run is stuck at "approval required"**
Open the agent panel and approve or deny. Non-interactive CLI runs need someone to approve in the
web UI; the CLI prints the approval reason so you know what is waiting.

**The agent wrote to the wrong file**
All writes go through `resolveInside`, so paths are always inside the project workspace. Use the
Git tab to diff and revert. Overwrites of existing files are approval-gated; new files are not.

**"Refusing to write what looks like credentials"**
A secret pattern matched the content. Pass secrets through environment variables instead; the
policy exists to stop keys landing in repositories.

**Cancel does not stop a running command**
Cancellation aborts the model loop and signals the child process, but a command that ignores
SIGKILL-free teardown may need the terminal tab's `Ctrl+C`, or `pkill` in the terminal. Timeouts
(default 120 s) bound the worst case.

## Terminal

**Terminal is blank or does not echo**
The terminal requires WebSocket support through your proxy (`Upgrade`/`Connection` headers for
`/ws/`). Without `util-linux`, AD NOVA falls back to a pipe-based shell with reduced line editing.

**Shell starts in the wrong directory**
It starts in the project workspace by design (`…/workspaces/prj_…`). `cd` persists for the
session only.

## Previews

**"The dev server did not respond within 45 seconds"**
The preview panel shows the server's last lines. Frequent causes: dependencies not installed
(`bun install` in the project terminal), the dev script ignores `PORT`, or it binds only to
`localhost` inside a container. For Vite use `vite --host 0.0.0.0`; AD NOVA passes `PORT` and
`HOST`.

**Preview loads a blank page**
Open the preview logs. Static previews serve `index.html` from the workspace root. For dev servers,
AD NOVA rewrites root-absolute asset URLs (`/main.js`, `/@vite/client`) to stay under
`/api/projects/:id/preview/`; if a framework emits assets from an absolute origin or a base path of
its own (`base: '/sub/'` in Vite), set it to `./` or `/`. A 404 in the logs points at the missing
file.

**Vite/Next prints a different port than the one allocated**
That is expected: frameworks ignore `PORT`. AD NOVA reads the port from the server's own banner
(Vite `Local:`, Next `ready … url:`) and proxies that, which is why the panel shows the real port.

**Changes do not appear**
WebSocket HMR is not proxied. Use the refresh button in the preview toolbar (or restart the
preview).

## Desktop

**"AD NOVA server not found" on launch**
The desktop shell needs Bun installed (`https://bun.sh`) to run the local server, or set
`ADNOVA_URL` to an existing instance. The shell tells you which is missing.

**Desktop window opens but the page is blank**
Check the terminal output where you launched Electron; server-side errors are echoed there. If you
built the app, confirm `web/dist` exists before packaging.

## Testing

**Tests fail with ECONNREFUSED partway through `tests/api.test.ts`**
A test timed out and the suite's cleanup stopped the child server. Re-run the single failing test
(`bun test tests/api.test.ts -t "…"`) to see its own error; the suite needs about 6 s total.

**API test picks a busy port**
It selects a random port in 4400–4799. If that range is occupied, change `PORT` in
`tests/api.test.ts`.
