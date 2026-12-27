#!/usr/bin/env bash
# Input is a staged DMG or the exact NSIS installer produced by CI.
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
file=$1
version=$2
prefix=${file%.*}
target=${prefix##*/}
key="${TEMPOLIST_KEY_DIR:-$HOME/.tauri}/$target.key"
cmp "$key.pub" "$dir/../apps/client/src-tauri/updates/$target.key.pub"
case "$target" in
  tempolist-macos-*)
    mount=$(mktemp -d)
    hdiutil verify "$file" >/dev/null
    hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$file" >/dev/null
    trap 'hdiutil detach "$mount" >/dev/null; rmdir "$mount"' EXIT
    app="$mount/时序清单.app"
    info="$app/Contents/Info.plist"
    codesign --verify --deep --strict "$app"
    [[ $(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$info") == "$version" ]]
    [[ $(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$info") == io.github.openx123.tempolist ]]
    arch=arm64
    if [[ $target == tempolist-macos-x64 ]]; then arch=x86_64; fi
    [[ $(lipo -archs "$app/Contents/MacOS/tempolist") == "$arch" ]]
    file=$prefix.app.tar.gz
    COPYFILE_DISABLE=1 tar --format=ustar -czf "$file" -C "$mount" 时序清单.app
    ;;
  tempolist-windows-x64)
    [[ $(head -c2 "$file") == MZ ]]
    ;;
  *) exit 1 ;;
esac
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
pnpm --dir "$dir/../apps/client" tauri signer sign -f "$key" --app-version "$version" "$file" >/dev/null
python3 - "$file" "$version" "$prefix.json" <<'PY'
import json,sys
from pathlib import Path
file,version,out=sys.argv[1:]
Path(out).write_text(json.dumps(dict(version=version,signature=Path(file+'.sig').read_text().strip(),
    url="https://todo.hk.artai.top/download/"+Path(file).name),indent=2)+'\n')
PY
rm "$file.sig"
