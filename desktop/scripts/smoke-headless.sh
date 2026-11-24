#!/usr/bin/env bash
# Headless verification of the desktop shell.
#
# Needs a display (a real X server, Xvfb or Ozone headless) and, on a machine
# without GTK, a library prefix pointed at by ADNOVA_SMOKE_LIBS. Exits non-zero
# unless a window is created and a page is reachable over the DevTools protocol.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/.." || exit 1
DISPLAY="${DISPLAY:-:99}"
export DISPLAY
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/xdg}"
mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null
if [ -n "${ADNOVA_SMOKE_LIBS:-}" ]; then
  export LD_LIBRARY_PATH="$ADNOVA_SMOKE_LIBS/usr/lib/x86_64-linux-gnu:$ADNOVA_SMOKE_LIBS/lib/x86_64-linux-gnu"
  export PATH="$ADNOVA_SMOKE_LIBS/usr/bin:$PATH"
  [ -f /tmp/fonts.conf ] && export FONTCONFIG_FILE=/tmp/fonts.conf
fi
LOG="${ADNOVA_SMOKE_LOG:-/tmp/adnova-desktop-smoke.log}"
PORT="${ADNOVA_PORT:-4310}"
CDP_PORT="${ADNOVA_CDP_PORT:-9222}"

./node_modules/electron/dist/electron . \
  --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --remote-debugging-port="$CDP_PORT" > "$LOG" 2>&1 &
EPID=$!
trap 'kill "$EPID" 2>/dev/null' EXIT

for i in $(seq 1 40); do
  curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" > /dev/null 2>&1 && break
  sleep 1
done
sleep 5

STATUS=0
echo "health: $(curl -s -m 3 "http://127.0.0.1:$PORT/api/health" || echo 'no response')"
TARGETS=$(curl -s -m 3 "http://127.0.0.1:$CDP_PORT/json" || true)
echo "$TARGETS" | tr ',' '\n' | grep -E '"(title|url)"' | head -4
if ! echo "$TARGETS" | grep -q '"type": *"page"'; then
  echo "FAIL: no page target"
  STATUS=1
fi
if grep -qiE 'renderer process crashed' "$LOG"; then
  echo "FAIL: renderer crashed"
  STATUS=1
fi
if [ "$STATUS" -eq 0 ] && command -v bun > /dev/null; then
  bun "$HERE/cdp-shot.ts" || STATUS=1
fi
echo "--- last log lines ---"
tail -12 "$LOG"
exit "$STATUS"
