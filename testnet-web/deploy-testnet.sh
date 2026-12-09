#!/usr/bin/env bash
# deploy-testnet.sh - sync the static testnet UI and reload Caddy.
# Runs ON the VPS:  bash /tmp/testnet-web/deploy-testnet.sh /tmp/testnet-web
# Never touches feed files: ${TRAC_ROOT}/status.json, ${TRAC_ROOT}/trac-history.json,
# ${FLOP_ROOT}/fleet.json. Other Caddy site blocks stay byte-for-byte untouched.
set -euo pipefail

SRC="${1:-/tmp/testnet-web}"
HOME_ROOT="/var/www/testnet-home"
TRAC_ROOT="/var/www/testnet-trac"
FLOP_ROOT="/var/www/testnet-flop"
CADDYFILE="/etc/caddy/Caddyfile"
SITE_BLOCK="${SRC}/Caddyfile.testnet"
MINER_UNIT="cg-delphi-miner"

miner_pid() {
  local pid
  pid="$(pm2 pid "${MINER_UNIT}" 2>/dev/null | tr -d '[:space:]')"
  if [ -z "${pid}" ]; then
    pid="$(pgrep -f 'delphi-evidence-agent/dist/src/index.js' | head -n 1 || true)"
  fi
  echo "${pid:-none}"
}

[ -d "${SRC}" ] || { echo "error: source dir ${SRC} not found"; exit 1; }
[ -f "${SITE_BLOCK}" ] || { echo "error: ${SITE_BLOCK} not found"; exit 1; }
for d in "${HOME_ROOT}" "${TRAC_ROOT}" "${FLOP_ROOT}"; do
  [ -d "${d}" ] || { echo "error: document root ${d} not found"; exit 1; }
done
[ -f "${CADDYFILE}" ] || { echo "error: ${CADDYFILE} not found"; exit 1; }

echo "==> recording ${MINER_UNIT} PID before reload"
MINER_PID_BEFORE="$(miner_pid)"
echo "    ${MINER_UNIT} PID=${MINER_PID_BEFORE}"

echo "==> syncing static UI into ${HOME_ROOT}"
install -d -m 0755 "${HOME_ROOT}/assets"
install -m 0644 "${SRC}/index.html" "${HOME_ROOT}/index.html"
install -m 0644 "${SRC}/404.html" "${HOME_ROOT}/404.html"
install -m 0644 "${SRC}/favicon.svg" "${HOME_ROOT}/favicon.svg"
for f in "${SRC}/assets/"*; do
  install -m 0644 "$f" "${HOME_ROOT}/assets/$(basename "$f")"
done

echo "==> syncing monitor pages (feed JSON files are never touched)"
if id ubuntu >/dev/null 2>&1; then
  install -o ubuntu -g www-data -m 0644 "${SRC}/trac/index.html" "${TRAC_ROOT}/index.html"
  install -o ubuntu -g www-data -m 0644 "${SRC}/flop/index.html" "${FLOP_ROOT}/index.html"
else
  install -m 0644 "${SRC}/trac/index.html" "${TRAC_ROOT}/index.html"
  install -m 0644 "${SRC}/flop/index.html" "${FLOP_ROOT}/index.html"
fi
echo "    ${TRAC_ROOT}/status.json, trac-history.json and ${FLOP_ROOT}/fleet.json left untouched"

echo "==> backing up ${CADDYFILE}"
BACKUP="${CADDYFILE}.bak.testnet-$(date +%Y%m%d-%H%M%S)"
cp -p "${CADDYFILE}" "${BACKUP}"
echo "    backup: ${BACKUP}"

echo "==> replacing testnet.creativegrace.tech block (brace-balanced)"
python3 - "${CADDYFILE}" "${SITE_BLOCK}" <<'PY'
import re, sys
path, block_path = sys.argv[1], sys.argv[2]
src = open(path).read()
block = open(block_path).read()
m = re.search(r'^testnet\.creativegrace\.tech\s*\{', src, re.M)
if not m:
    sys.exit("error: testnet.creativegrace.tech block not found")
start = m.start()
i = m.end() - 1
depth = 0
in_str = False
for j in range(i, len(src)):
    c = src[j]
    if c == '"' and (j == 0 or src[j-1] != '\\'):
        in_str = not in_str
    if in_str:
        continue
    if c == '{':
        depth += 1
    elif c == '}':
        depth -= 1
        if depth == 0:
            end = j + 1
            break
else:
    sys.exit("error: unbalanced braces in testnet block")
# keep the rest of the file byte-for-byte identical
out = src[:start] + block.strip() + src[end:]
open(path, "w").write(out)
print("    replaced", end - start, "bytes with", len(block.strip()), "bytes")
PY

echo "==> validating caddy config"
if ! caddy validate --config "${CADDYFILE}" --adapter caddyfile; then
  echo "error: caddy validate failed; restoring backup ${BACKUP}"
  cp -p "${BACKUP}" "${CADDYFILE}"
  exit 1
fi

echo "==> reloading caddy"
systemctl reload caddy

echo "==> verifying ${MINER_UNIT} PID unchanged"
MINER_PID_AFTER="$(miner_pid)"
if [ "${MINER_PID_BEFORE}" != "none" ] && [ "${MINER_PID_BEFORE}" != "${MINER_PID_AFTER}" ]; then
  echo "error: ${MINER_UNIT} PID changed (${MINER_PID_BEFORE} -> ${MINER_PID_AFTER})"; exit 1
fi
echo "    ${MINER_UNIT} PID=${MINER_PID_AFTER} (unchanged)"

echo "==> smoke-testing routes"
BASE="https://testnet.creativegrace.tech"
check() { # path expected
  code="$(curl -s -o /dev/null -w '%{http_code}' "${BASE}$1")"
  if [ "$code" != "$2" ]; then echo "error: $1 returned $code, expected $2"; exit 1; fi
  echo "    $1 -> $code"
}
check "/" 200
check "/trac/" 200
check "/flop/" 200
check "/trac/status.json" 200
check "/flop/fleet.json" 200
check "/does-not-exist" 404
body="$(curl -s "${BASE}/does-not-exist")"
if ! printf '%s' "${body}" | grep -q "Signal Lost"; then
  echo "error: /does-not-exist did not render the styled 404 page"; exit 1
fi
echo "    /does-not-exist renders styled 404 (Signal Lost)"

echo "==> deploy complete"
