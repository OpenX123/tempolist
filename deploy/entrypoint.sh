#!/bin/sh
set -e
python -m alembic upgrade head
# 每次启动换一个初始化码，所有进程共用。初始化完成后不再使用。
export SETUP_CODE="$(python -c 'from app.auth.service import new_code; print(new_code())')"
# SQLite 只跑一个进程：变更通知在进程内，多进程会让其他设备收不到即时更新。
case "$DATABASE_URL" in sqlite*) WORKERS=1 ;; esac
# SSE 长连接不会自己结束，限时退出，否则停机和升级要等到被强制终止。
exec python -m uvicorn app.main:create_app --factory --host "${HOST:-0.0.0.0}" --port "${PORT:-8000}" \
  --workers "${WORKERS:-1}" --timeout-graceful-shutdown 5
