# Testing the preview element picker

The preview picker needs a Chromium-based browser. On hosts without Chrome,
root access or Chrome's shared libraries, use the self-contained
`@sparticuz/chromium` build. The setup script installs it under `/tmp`; it does
not change this repository's dependencies or lockfile.

## Requirements

- Linux x86_64 (verified on Ubuntu 24.04)
- Bun 1.1 or newer
- Network access to npm
- About 300 MB free under `/tmp`
- No root or system packages required

## 1. Install the test browser

From the repository root:

```bash
bun scripts/setup-test-chromium.ts
```

The script:

1. Installs the pinned `@sparticuz/chromium` package in `/tmp/adnova-chromium`.
2. Extracts the Chromium binary to `/tmp/chromium`.
3. Extracts its bundled NSS libraries to `/tmp/al2023/lib` and fonts to
   `/tmp/fonts`.
4. Starts the binary once and verifies that it prints a DevTools endpoint.
5. Writes `/tmp/adnova-chromium.env` with the required environment variables.

Finish with:

```bash
source /tmp/adnova-chromium.env
```

The variables are:

```bash
export ADNOVA_CHROME_PATH=/tmp/chromium
export FONTCONFIG_PATH=/tmp/fonts
export LD_LIBRARY_PATH=/tmp/al2023/lib
```

`LD_LIBRARY_PATH` is required: the headless build links against NSS libraries
that are not installed on the host.

## 2. Start the app

If dependencies or the web build were lost with the sandbox, restore them first:

```bash
bun install
bun run build:web
```

Then start the server in the shell that sourced the environment file:

```bash
# Use the current preview origin, or http://localhost:3000 for a local browser.
PORT=3000 \
ADNOVA_DATA_DIR=/tmp/adnova-browser-data \
ADNOVA_PUBLIC_URL=http://localhost:3000 \
bun run start
```

Restart the server after running the setup script. A server that was already
running does not inherit the new environment variables.

```bash
# If an older test server is still running, stop that process first.
kill <server-pid>
```

## 3. Retest the picker

1. Sign in and open a project with a static preview.
2. Open **Live preview** and start it.
3. Click **Pick element**, then click an element in the preview (for example the
   main heading).
4. Confirm the toast says `Picked <selector>` and the chat receives a
   `Preview element` card containing:
   - the selector and element size;
   - visible text and computed styles;
   - a cropped image that opens at full size.
5. Send a prompt. The picked selector and styles are added to the next run's
   context. When the selected model supports vision, the stored crop is attached
   as an image. Text-only models receive the selector and styles without pixels.

## Troubleshooting

- **`No Chrome or Chromium was found`**: source
  `/tmp/adnova-chromium.env` and restart the server. Check
  `echo "$ADNOVA_CHROME_PATH"` and that the file exists.
- **`libnspr4.so` or `libnss3.so` not found**: `LD_LIBRARY_PATH` was not
  inherited. Source the environment file and restart the server.
- **Picker returns 502**: inspect the server log. If the message says Chromium
  is missing, the browser env vars are not set in the server process.
- **Setup succeeds but the browser cannot start after a sandbox restore**:
  `/tmp` was wiped. Re-run `bun scripts/setup-test-chromium.ts`; do not assume
  the old binary survived.
- **Download fails**: the script pins `@sparticuz/chromium@158.0.1`. Check npm
  connectivity, then update the pinned version deliberately if needed.

## Cleanup

Stop the AD NOVA server before removing the extracted browser, then:

```bash
rm -rf /tmp/adnova-chromium \
  /tmp/chromium \
  /tmp/al2023 \
  /tmp/fonts \
  /tmp/adnova-chromium.env
```

The cleanup removes only test tooling. It does not touch project files, the
application database or the workspace.
