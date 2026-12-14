#!/bin/bash
set -u
cd /home/hypertv/puig-adserver || exit 1
pid=$(ss -ltnp 2>/dev/null | sed -n '/:3400 /{s/.*pid=\([0-9][0-9]*\).*/\1/p; q}')
if [ -n "${pid:-}" ]; then kill "$pid" 2>/dev/null; fi
pkill -f 'puig-adserver/server.mjs' 2>/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if ! ss -ltn 2>/dev/null | grep -q ':3400 '; then break; fi
  sleep 0.3
done
PORT=3400 setsid node server.mjs >> /home/hypertv/puig-adserver.log 2>&1 < /dev/null &
sleep 1
curl -s -o /dev/null -w 'AD_HTTP=%{http_code}\n' http://127.0.0.1:3400/health
