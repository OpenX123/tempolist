#!/usr/bin/env bash
set -euo pipefail
: "${RELEASE_HOST:?Set RELEASE_HOST to your SSH destination}"
version=${1:?Pass version and one or more desktop packages}
shift
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $# -gt 0 ]]
dir=$(cd "$(dirname "$0")" && pwd)
python3 "$dir/security_gate.py"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp "$dir/site/index.html" "$dir/render-download.py" "$stage/"
for file in "$@"; do
  case "${file##*/}" in
    *_aarch64.dmg|tempolist-macos-aarch64.dmg) name=tempolist-macos-aarch64.dmg ;;
    *_x64.dmg|tempolist-macos-x64.dmg) name=tempolist-macos-x64.dmg ;;
    tempolist-windows-x64.exe) name=tempolist-windows-x64.exe ;;
    *) echo "Unknown desktop package: $file" >&2; exit 1 ;;
  esac
  cp "$file" "$stage/$name"
  "$dir/sign-update.sh" "$stage/$name" "$version"
  echo "$version" > "$stage/$name.version"
done
cd "$stage"
shasum -a 256 tempolist-* > desktop.sha
COPYFILE_DISABLE=1 tar --format=ustar -cf - * | ssh "$RELEASE_HOST" '
set -eu
cd /opt/1panel/www/sites/tempolist
release=$(mktemp -d releases/desktop.XXXXXXXX)
exec 9>.publish.lock
flock 9
cp -R download/. "$release/"
tar xmf - -C "$release"
(
  cd "$release"
  sha256sum -c desktop.sha
  sha256sum -c SHA256SUMS
  python3 render-download.py
  rm render-download.py desktop.sha
)
chmod 755 "$release"
chmod 644 "$release"/*
ln -s "$release" "$release.link"
mv -Tf "$release.link" download
echo "$release"
'
