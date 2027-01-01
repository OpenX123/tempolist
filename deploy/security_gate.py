"""统一的发布前依赖检查。默认只检查依赖，只有显式 --deploy 才能启动容器。"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LOCKS = {"pnpm-lock.yaml": "pnpm", "server/uv.lock": "uv", "apps/client/src-tauri/Cargo.lock": "cargo"}


def scan(mode, target, cwd, *options):
    # 仅在本机比对公开公告。隔离工作目录和参数，避免本地忽略规则悄悄改变发布策略。
    cmd = ["trivy", mode, "--scanners", "vuln", "--format", "json", "--list-all-pkgs",
           "--config", "", "--ignorefile", "", "--disable-telemetry", "--skip-version-check",
           "--offline-scan", "--no-progress", *options, target]
    env = {k: v for k, v in os.environ.items() if not k.startswith("TRIVY_")}
    raw = subprocess.run(cmd, cwd=cwd, env=env, check=True, stdout=subprocess.PIPE, text=True).stdout
    results = json.loads(raw)["Results"]
    packages = [r for r in results if r.get("Packages")]
    if mode == "fs":
        scanned = {(r["Target"], r["Type"]) for r in packages}
        missing = [path for path, kind in LOCKS.items() if (path, kind) not in scanned]
        if missing:
            raise ValueError("未识别完整依赖清单 " + ", ".join(missing))
    elif not any(r["Class"] == "os-pkgs" for r in packages):
        raise ValueError("未识别容器系统软件包 " + target)

    blocked = 0
    for result in results:
        for item in result.get("Vulnerabilities") or []:
            level = item["Severity"]
            if level in ("HIGH", "CRITICAL"):
                blocked += 1
            # 只输出人工判断所需的包信息，不记录环境、原始报告或凭据。
            print(target, level, item["VulnerabilityID"], item["PkgName"], item.get("InstalledVersion", ""),
                  "可用修复版本", item.get("FixedVersion") or "待定")
    print(f"{target} 已检查 {sum(len(r['Packages']) for r in packages)} 项依赖，高危及以上 {blocked} 项")
    return blocked


def docker(*args, capture=False):
    return subprocess.run(["docker", *args], cwd=HERE, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def images():
    names = docker("compose", "config", "--images", capture=True).splitlines()
    if not names:
        raise ValueError("Compose 未返回镜像")
    ids = {name: docker("image", "inspect", "--format", "{{.Id}}", name, capture=True).strip() for name in names}
    if not all(ids.values()):
        raise ValueError("无法确认镜像编号")
    return ids


def check(containers, deploy):
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        for name in [*LOCKS, "package.json", "server/pyproject.toml"]:
            dst = work / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, dst)
        blocked = scan("fs", ".", work, "--include-dev-deps")
        if not containers:
            return blocked

        # 构建阶段的基础镜像也需要检查。运行镜像始终按本地 Compose 实际选用的版本检查。
        bases = {line.split()[1] for source in ("Dockerfile", "caddy.Dockerfile")
                 for line in (HERE / source).read_text().splitlines() if line.startswith("FROM ")}
        for base in sorted(bases):
            blocked += scan("image", base, work, "--image-src", "docker,remote")
        if blocked and deploy:
            return blocked
        docker("compose", "build", "--pull")
        docker("compose", "pull", "--ignore-buildable", "--policy", "missing")
        checked = images()
        for name in checked:
            blocked += scan("image", name, work, "--image-src", "docker")
        if deploy and not blocked:
            if checked != images():
                raise ValueError("待部署镜像已变化，请重新检查")
            docker("compose", "up", "-d", "--no-build", "--pull", "never")
        return blocked


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--containers", action="store_true", help="同时构建和检查 Compose 镜像，不启动服务")
    group.add_argument("--deploy", action="store_true", help="构建和检查镜像，检查通过后部署")
    args = parser.parse_args(argv)
    try:
        blocked = check(args.containers or args.deploy, args.deploy)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        print("依赖检查未完成，停止发布。", exc, file=sys.stderr)
        return 2
    if blocked:
        print("有高危或严重公告，停止发布。请核实修复版本并重新检查。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
