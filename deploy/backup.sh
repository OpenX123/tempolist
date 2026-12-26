#!/bin/sh
# 备份一次：导出、试恢复到临时库，成功才保存，并清理 30 天前的旧文件。定时运行见 README.md。
set -eu
umask 077
cd "$(dirname "$0")"
dir=${BACKUP_DIR:-/var/backups/tempolist}
file=$dir/tempolist-$(date +%Y%m%d-%H%M%S).tldb
mkdir -p "$dir"
trap 'rm -f "$file.part"' EXIT

docker compose exec -T app sh -euc '
  umask 077
  d=$(mktemp -d); trap "rm -rf $d" EXIT
  python -m app.ops backup "$d/backup.tldb" >&2
  python -m app.ops restore "$d/backup.tldb" --db "sqlite+aiosqlite:///$d/check.db" >&2
  cat "$d/backup.tldb"' > "$file.part"

mv "$file.part" "$file"
find "$dir" -name 'tempolist-*.tldb' -mtime +30 -delete
echo "$(date '+%F %T') 备份成功 $file $(wc -c < "$file" | tr -d ' ') 字节"
