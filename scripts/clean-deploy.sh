#!/usr/bin/env bash
# clean-deploy.sh — collision-free deploy of cg-delphi-miner + cg-hackathon-ui.
# Run ON THE VPS as root: bash scripts/clean-deploy.sh
set -euo pipefail
cd /root/delphi-evidence-agent

echo "== Step B: stop old pm2 apps =="
pm2 stop cg-delphi-miner cg-hackathon-ui 2>/dev/null || true
pm2 delete cg-delphi-miner cg-hackathon-ui 2>/dev/null || true

echo "== Step C: kill orphan delphi-evidence-agent / chromium processes =="
pkill -f 'delphi-evidence-agent.*(node|tsx)' 2>/dev/null || true
pkill -f 'headless_shell|chromium.*delphi-evidence-agent' 2>/dev/null || true
sleep 2

echo "== Step D: clear stale state (submissions + idempotency keys preserved) =="
rm -f ./data/live.lock
node dist/src/cli/clearStaleOnDeploy.js

echo "== Step E: start clean =="
pm2 start ecosystem.config.cjs
pm2 save
pm2 list
