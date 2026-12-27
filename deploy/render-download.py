"""Render download links from the checked files in a staged release."""
import hashlib
import json
import re
from pathlib import Path

base = "https://todo.hk.artai.top/download/"
android = json.loads(Path("latest.json").read_text())
desktop = {}
links = []
for filename, label in (
    ("tempolist-windows-x64.exe", "Windows · x64 测试版"),
    ("tempolist-macos-aarch64.dmg", "macOS · Apple 芯片"),
    ("tempolist-macos-x64.dmg", "macOS · Intel"),
):
    file = Path(filename)
    if not file.is_file():
        continue
    version = Path(filename + ".version").read_text().strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Invalid version for " + filename)
    size = file.stat().st_size
    desktop[filename] = dict(version=version, bytes=size, url=base + filename,
                             sha256=hashlib.sha256(file.read_bytes()).hexdigest())
    links.append(f'<a href="{filename}" download>{label}<small>v{version} · {size/1e6:.1f} MB</small></a>')
Path("desktop.json").write_text(json.dumps(desktop, indent=2) + "\n")
page = Path("index.html")
page.write_text(page.read_text().replace("@VERSION@", android["versionName"])
                .replace("@SIZE@", f'{android["bytes"]/1e6:.1f}')
                .replace("@SHA@", android["sha256"])
                .replace("<!-- DESKTOP_LINKS -->", "\n".join(links)))
