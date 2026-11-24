# Installation

## Requirements

| Component | Required | Notes |
| --- | --- | --- |
| Bun | Yes, ≥ 1.1 (tested 1.4.5) | Runtime and package manager. |
| git | Recommended | Git panel, commits, branches. |
| ripgrep (`rg`) | Optional | Faster search; falls back to a JS walker. |
| util-linux (`script`, `prlimit`) | Optional | PTY terminal and resource caps. |
| Ollama | Optional | Local inference. |
| Docker | Optional | Container sandbox mode and Docker deployment. |
| Node.js 18+ | Optional | Only if you build desktop installers. |

Hardware for the server itself is modest (1 vCPU / 1 GB is enough for the control plane). Model
inference is the expensive part; see [MODEL_PROVIDERS.md](MODEL_PROVIDERS.md).

## 1. Server from source (recommended first run)

```bash
git clone https://github.com/codemods88/ADNOVA-AICODER.git
cd ADNOVA-AICODER
cd adnova
bun install
cp .env.example .env
bun run build:web          # builds the client the server serves
bun run server             # http://localhost:4310
```

The first account you register becomes the administrator. To pre-create one instead, set
`ADNOVA_ADMIN_EMAIL` and `ADNOVA_ADMIN_PASSWORD` in `.env` before first start.

### Development mode

```bash
bun run server            # terminal 1: API on :4310
bun run dev               # terminal 2: Vite on :5273 with /api and /ws proxied
```

### Optional demo data

```bash
ADNOVA_URL=http://127.0.0.1:4310 bun scripts/demo-seed.ts
# demo@adnova.local / adnovademo123
```

This creates a project, starts its preview and runs one agent task. It works with any provider;
with `ADNOVA_MOCK_PROVIDER=1` the deterministic echo model is used, which performs **no
inference** and simply repeats the prompt.

## 2. Command line client

From the repository, without installing anything globally:

```bash
bun run cli -- help
```

Or link the binary:

```bash
cd adnova/cli && bun link        # provides `adnova` on PATH
```

Compile a standalone binary (produces `dist/adnova`):

```bash
bun run build:cli
```

Connect it:

```bash
adnova login --url http://127.0.0.1:4310 --token adnova_xxx
# create the token in the web UI: Settings → API tokens
adnova doctor
```

`ADNOVA_URL` and `ADNOVA_TOKEN` environment variables override the stored config. Credentials are
written to `~/.config/adnova/config.json` with mode 0600.

## 3. Desktop application

The desktop app is an Electron shell around the same client, with a native menu and a local
server supervisor.

**Run from source:**

```bash
cd adnova
bun install
bun run build:web
cd desktop
bunx electron .
```

The shell looks for Bun and starts the server on `127.0.0.1:4310` with its own data directory
(`app.getPath('userData')/adnova-data`). If Bun is not installed, set `ADNOVA_URL` to an existing
instance and the shell will attach to it instead.

**Build installers:**

```bash
cd desktop
bunx electron-builder --linux AppImage deb   # Linux
bunx electron-builder --win nsis             # Windows (run on Windows or Wine)
bunx electron-builder --mac dmg              # macOS (must run on macOS)
```

Output lands in `desktop/release/`. A GitHub Actions workflow
(`.github/workflows/adnova-desktop.yml`) builds all three on native runners; cross-building
Windows/macOS installers from Linux is not supported by Electron.

**Verified on Linux (headless, 2026-11-24):** Electron 33.2.1 was installed and the shell was run
under Xvfb. The window opened, started its bundled Bun server, rendered the client, and completed a
registration plus dashboard load. The exact environment setup (no root, no system GTK, virtual
display) is recorded in [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md#desktop-verification).

![AD NOVA desktop shell](docs/screenshot-desktop.png)

**Installers:** Linux, Windows and macOS packages are not built here — no macOS/Windows runner and
no room for the packaging toolchain. `electron-builder` configuration is complete and
`.github/workflows/adnova-desktop.yml` builds all three on native runners.

## 4. Docker

See [DEPLOYMENT.md](DEPLOYMENT.md) for the compose file, reverse proxy, TLS and backups.

## 5. Updating

```bash
git fetch upstream            # upstream = CodebuffAI/freebuff
git merge upstream/main       # optional: keep the fork in sync with upstream
cd adnova && bun install && bun run build:web
# restart the server; the SQLite schema is created with IF NOT EXISTS on boot
```

Back up `ADNOVA_DATA_DIR` before upgrading: it contains the database, encrypted provider keys and
all project workspaces.
