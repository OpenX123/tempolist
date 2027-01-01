#!/bin/sh
# 由主机定时执行。应用只负责快照与试恢复，备份私钥无需进入应用或日常备份主机。
set -eu
umask 077
action=${1:-backup}
dir=${BACKUP_DIR:-/var/backups/tempolist}
remote=${BACKUP_S3_URI:-}
work=
alert=backup_failed
stage=setup

finish() {
  status=$?
  [ -z "$work" ] || rm -rf "$work" || status=1
  if [ "$status" -ne 0 ]; then
    echo "$alert stage=$stage" >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

# 演练只写隔离的临时目录，先完整验证密文，再交给原恢复命令检查库和原图。
drill() {
  alert=backup_drill_failed
  stage=archive
  test -f "$1" && test -s "$1" || exit 1
  case "$1" in
    *.tlbackup|*.tlbackup.age) kind=full ;;
    *.tldb|*.tldb.age) kind=database ;;
    *) exit 1 ;;
  esac
  input=$1
  case "$1" in
    *.age)
      stage=decryption
      test -f "${BACKUP_AGE_IDENTITY:-}" && test -s "$BACKUP_AGE_IDENTITY" || exit 1
      work=$(mktemp -d "${TMPDIR:-/tmp}/backup.XXXXXXXXXXXX")
      input=$work/decrypted
      age -d -i "$BACKUP_AGE_IDENTITY" < "$1" > "$input" 2>/dev/null
      ;;
  esac
  stage=restore
  docker compose exec -T app sh -euc '
    umask 077
    d=$(mktemp -d "${TMPDIR:-/data}/backup.XXXXXXXX")
    cleanup() { rm -rf "$d"; }
    trap cleanup EXIT
    export TMPDIR="$d"
    cat > "$d/source"
    db="sqlite+aiosqlite:///$d/check.db"
    if [ "$1" = full ]; then
      python -m app.ops restore-full "$d/source" --db "$db" --image-dir "$d/images"
    else
      python -m app.ops restore "$d/source" --db "$db"
    fi
  ' sh "$kind" < "$input"
  echo "backup_drill_ok kind=$kind"
}

# 原目录一旦开启加密，就算定时任务意外丢失环境变量，也不能重新生成明文。
check_config() {
  suffix=
  if [ "${BACKUP_AGE_RECIPIENTS+x}" = x ]; then
    test -f "$BACKUP_AGE_RECIPIENTS" && test -s "$BACKUP_AGE_RECIPIENTS" || exit 1
    suffix=.age
  elif [ -e "$dir/.require-age" ]; then
    exit 1
  fi
  if [ "${BACKUP_S3_URI+x}" = x ]; then
    test -n "$suffix" || exit 1
    case "$remote" in
      *[!a-zA-Z0-9._:/-]*) exit 1 ;;
      s3://[a-z0-9]*) ;;
      *) exit 1 ;;
    esac
  elif [ -e "$dir/.require-s3" ]; then
    exit 1
  fi
}

check_age() {
  alert=backup_stale
  check_config
  stage=freshness
  hours=${BACKUP_MAX_AGE_HOURS:-36}
  case "$hours" in 0*|*[!0-9]*) exit 1 ;; esac
  test "$hours" -le 8760
  {
    IFS= read -r stamp
    IFS= read -r name
    IFS= read -r target
  } < "$dir/.last-success"
  case "$name" in
    */*) exit 1 ;;
    tempolist-*.tlbackup"$suffix") ;;
    *) exit 1 ;;
  esac
  now=$(date +%s)
  test "$remote" = "$target"
  test "$stamp" -le "$now"
  test "$stamp" -gt "$((now - hours * 3600))"
  test -f "$dir/$name" && test -s "$dir/$name" || exit 1
  echo "backup_current"
}

snapshot() {
  docker compose exec -T app sh -euc '
    umask 077
    d=$(mktemp -d "${TMPDIR:-/data}/backup.XXXXXXXX")
    cleanup() { rm -rf "$d"; }
    trap cleanup EXIT
    export TMPDIR="$d"
    if ! python -m app.ops backup-full "$d/backup.tlbackup" >&2; then
      test -s "$d/backup.db-only.tldb" || exit 1
      cat "$d/backup.db-only.tldb"
      exit 41
    fi
    python -m app.ops restore-full "$d/backup.tlbackup" --db "sqlite+aiosqlite:///$d/check.db" --image-dir "$d/images" >&2
    test -s "$d/backup.tlbackup"
    cat "$d/backup.tlbackup"'
}

upload() {
  stage=upload
  target=${remote%/}/$name
  aws s3 cp "$file" "$target" --only-show-errors 2>/dev/null
  # 逐字节回读，兼容分片上传和不提供统一对象摘要的 S3 实现。
  stage=readback
  (aws s3 cp "$target" - --only-show-errors 2>/dev/null && touch "$work/read-ok") | cmp -s "$file" -
  test -f "$work/read-ok"
}

case "$action" in
  drill)
    [ "$#" -eq 2 ] || exit 1
    case "$2" in /*) archive=$2 ;; *) archive=$PWD/$2 ;; esac
    cd "$(dirname "$0")"
    drill "$archive"
    exit 0 ;;
  check) [ "$#" -eq 1 ] || exit 1 ;;
  backup) [ "$#" -le 1 ] || exit 1 ;;
  *) echo "用法：backup.sh [backup | check | drill 归档路径]" >&2; exit 1 ;;
esac
cd "$(dirname "$0")"
if [ "$action" = check ]; then check_age; exit 0; fi

check_config
mkdir -p "$dir"
work=$(mktemp -d "$dir/.tempolist.XXXXXXXXXXXX")
part=$work/part
status=0
stage=snapshot
if [ -n "$suffix" ]; then
  touch "$dir/.require-age"
  if [ -n "$remote" ]; then touch "$dir/.require-s3"; fi
  command -v age >/dev/null
  # POSIX 管道只报告末端状态。单独核对快照状态，截断的输入不能被加密后当成成功。
  stage=snapshot_or_encryption
  (snapshot || status=$?; echo "$status" > "$work/status") |
    age -R "$BACKUP_AGE_RECIPIENTS" > "$part" 2>/dev/null
  status=$(cat "$work/status")
else
  snapshot > "$part" || status=$?
fi
stage=publish
case "$status" in
  0) ext=.tlbackup ;;
  41) ext=.db-only.tldb ;;
  *) exit 1 ;;
esac
test -s "$part"
name=tempolist-$(date +%Y%m%d-%H%M%S)-${work##*.}$ext$suffix
file=$dir/$name
ln "$part" "$file"
if [ "$status" = 41 ]; then
  echo "完整备份失败，仅保存数据库应急副本 $name" >&2
fi
if [ -n "$remote" ]; then upload; fi
stage=emergency
test "$status" = 0
stage=complete
{
  date +%s
  printf '%s\n%s\n' "$name" "$remote"
} > "$work/ok"
find "$dir" -maxdepth 1 -type f -name "tempolist-*.tlbackup$suffix" -mtime +30 -delete
mv "$work/ok" "$dir/.last-success"
echo "$(date '+%F %T') 备份成功 $name $(wc -c < "$file" | tr -d ' ') 字节"
