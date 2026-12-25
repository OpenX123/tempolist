#!/bin/sh
set -eu
cd "$(dirname "$0")"
python -m alembic upgrade head
python -m uvicorn server.main:app --host 127.0.0.1 --port 8765 --log-level warning &
worker=$!
trap 'kill "$worker" 2>/dev/null || true;wait "$worker" 2>/dev/null || true' EXIT
python - <<'PY'
import httpx, time
for n in range(75):
    try:
        r=httpx.get("http://127.0.0.1:8765/api/tasks", timeout=1, trust_env=False)
        if r.status_code==200: break
    except httpx.TransportError: pass
    time.sleep(0.12)
else: raise SystemExit("服务未就绪")
PY
kill -0 "$worker"
python tests/contract.py
