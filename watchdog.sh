#!/bin/bash
# Nook live watchdog: restart the static server if it is down or not answering.
# Runs via Muse cron every 2 minutes. Stop permanently by removing the cron
# and killing the server (pkill -f "node server.mjs" in ~/workspace/nook).
cd ~/workspace/nook || exit 0
if curl -s -m 5 -o /dev/null -w "%{http_code}" http://localhost:3000/ | grep -q "200"; then
  exit 0
fi
pkill -f "node server.mjs" 2>/dev/null
sleep 1
nohup node server.mjs > /tmp/nook-server.log 2>&1 &
sleep 3
curl -s -m 5 -o /dev/null http://localhost:3000/ && echo "$(date -u +%FT%TZ) nook server restarted" >> /tmp/nook-watchdog.log
