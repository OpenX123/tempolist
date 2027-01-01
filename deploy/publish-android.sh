#!/usr/bin/env bash
set -euo pipefail
: "${RELEASE_HOST:?Set RELEASE_HOST to your SSH destination}"
apk=${1:?Pass a signed APK}
tools=${BUILD_TOOLS:-${ANDROID_HOME:-$HOME/Library/Android/sdk}/build-tools/36.0.0}
dir=$(cd "$(dirname "$0")" && pwd)
python3 "$dir/security_gate.py"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp "$apk" "$stage/tempolist.apk"
cert=$("$tools/apksigner" verify --print-certs "$stage/tempolist.apk")
grep -qx 'Signer #1 certificate SHA-256 digest: f6c274a00c0ecc289e0d2f31a606885add27d0ee8488b57ab53971aeed6188c2' <<< "$cert"
"$tools/aapt" dump badging "$stage/tempolist.apk" > "$stage/badging"
cp "$dir/site/"* "$dir/render-download.py" "$stage/"
src="$dir/../apps/client/src-tauri"
cp "$src/icons/128x128.png" "$stage/logo.png"
cp "$src"/gen/android/app/src/main/res/drawable-nodpi/widget_preview*.webp "$stage/"
cd "$stage"
shasum -a 256 tempolist.apk > SHA256SUMS
python3 - <<'PY'
import json,re,pathlib
P=pathlib.Path
b=P('badging').read_text()
m=re.search(r"^package: name='io\.github\.openx123\.tempolist' versionCode='(\d+)' versionName='([\d.]+)'",b)
if not m or "native-code: 'arm64-v8a'\n" not in b or "sdkVersion:'24'" not in b:
    raise SystemExit("Check application ID, ABI and minimum SDK against website")
sha=P('SHA256SUMS').read_text().split()[0]
size=P('tempolist.apk').stat().st_size
P('latest.json').write_text(json.dumps(dict(versionCode=int(m[1]),versionName=m[2],sha256=sha,bytes=size,url="https://todo.hk.artai.top/download/tempolist.apk"),indent=2))
PY
COPYFILE_DISABLE=1 tar --format=ustar -cf - render-download.py *.html *.png *.webp *.svg latest.json SHA256SUMS tempolist.apk | ssh "$RELEASE_HOST" '
set -eu
mkdir -p /opt/1panel/www/sites/tempolist/releases
cd /opt/1panel/www/sites/tempolist
release=$(mktemp -d releases/android.XXXXXXXX)
tar xmf - -C "$release"
(cd "$release" && sha256sum -c SHA256SUMS)
exec 9>.publish.lock
flock 9
if test -f download/latest.json; then
  python3 - "$release/latest.json" <<"PY"
import json,sys
with open("download/latest.json") as f:
    old=json.load(f)
with open(sys.argv[1]) as f:
    new=json.load(f)
if new["versionCode"] <= old["versionCode"] and new["sha256"] != old["sha256"]:
    raise SystemExit("Refusing to publish a different APK without increasing versionCode")
PY
fi
for file in download/tempolist-macos-* download/tempolist-windows-*; do
  if test -f "$file"; then cp "$file" "$release/"; fi
done
(cd "$release" && python3 render-download.py && rm render-download.py)
chmod 755 "$release"
chmod 644 "$release"/*
ln -s "$release" "$release.link"
mv -Tf "$release.link" download
echo "$release"
'
