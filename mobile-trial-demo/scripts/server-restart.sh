#!/bin/bash
# Restart the local demo server (port 3100) with the seeded trial store.
set -e
cd ~/.openclaw/workspace/BT_PayPal-solution
PID=$(lsof -nP -iTCP:3100 -sTCP:LISTEN -t 2>/dev/null | head -1 || true)
[ -n "$PID" ] && kill "$PID" 2>/dev/null && sleep 0.6
PORT=3100 nohup node server.js > /tmp/bt-local.log 2>&1 &
for i in $(seq 1 25); do
  if curl -sf "http://localhost:3100/api/trial/state?buyerId=ios-demo&productId=aurora-s1-trial" >/dev/null; then
    echo "server up on 3100"; exit 0
  fi
  sleep 0.4
done
echo "server failed to start"; tail -20 /tmp/bt-local.log; exit 1
