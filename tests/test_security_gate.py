"""使用模拟的 Trivy 和 Compose 验证发布门禁，不访问网络、镜像仓库或签名脚本。"""
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from deploy import security_gate as gate


def inventory(kind, path, severity="MEDIUM"):
    return {"Class": "os-pkgs" if kind == "debian" else "lang-pkgs", "Type": kind, "Target": path,
            "Packages": [{"Name": "sample"}],
            "Vulnerabilities": [{"VulnerabilityID": "DEMO-1", "PkgName": "sample", "Severity": severity}]}


class GateTest(unittest.TestCase):
    def setUp(self):
        self.locks = [inventory("pnpm", "pnpm-lock.yaml"), inventory("uv", "server/uv.lock"),
                      inventory("cargo", "apps/client/src-tauri/Cargo.lock")]
        self.actions = []
        self.images = ["tempolist:latest", "tempolist-caddy:local", "tempolist-postgres:17-local"]
        self.high = None
        self.retag = False
        self.fail = False

    def run_command(self, args, **kwargs):
        self.actions.append(args)
        self.assertTrue(kwargs["check"])
        result = ""
        if args[0] == "trivy":
            if self.fail:
                raise subprocess.CalledProcessError(1, args)
            if args[1] == "fs":
                self.assertTrue(all((Path(kwargs["cwd"]) / x["Target"]).is_file() for x in self.locks))
                items = self.locks
            else:
                items = [inventory("debian", "mock", "HIGH" if args[-1] == self.high else "LOW")]
            result = json.dumps({"Results": items})
        elif "--images" in args:
            result = "\n".join(self.images)
        elif "inspect" in args:
            result = "after" if self.retag and sum("inspect" in a for a in self.actions) > len(self.images) else "before"
        return subprocess.CompletedProcess(args, 0, result)

    def execute(self, *args):
        with patch("subprocess.run", self.run_command):
            return gate.main(list(args))

    def test_no_release_by_default(self):
        self.assertEqual(self.execute(), 0)
        self.assertEqual([a[:2] for a in self.actions], [["trivy", "fs"]])

    def test_block_high_or_incomplete(self):
        for case in ("HIGH", "CRITICAL", "missing", "empty", "failed"):
            with self.subTest(case=case):
                self.setUp()
                if case == "missing":
                    self.locks.pop()
                elif case == "empty":
                    self.locks[0]["Packages"] = []
                elif case == "failed":
                    self.fail = True
                else:
                    self.locks[1]["Vulnerabilities"][0]["Severity"] = case
                self.assertNotEqual(self.execute("--deploy"), 0)
                self.assertFalse(any("up" in a for a in self.actions))

    def test_image_block_and_check_only(self):
        for name in self.images:
            with self.subTest(image=name):
                self.actions.clear()
                self.high = name
                self.assertNotEqual(self.execute("--deploy"), 0)
                self.assertFalse(any("up" in a for a in self.actions))
        self.actions.clear()
        self.high = None
        self.assertEqual(self.execute("--containers"), 0)
        self.assertFalse(any("up" in a for a in self.actions))
        checked = {a[-1] for a in self.actions if a[:2] == ["trivy", "image"]}
        self.assertTrue(set(self.images) <= checked)
        self.assertTrue(any(name.startswith("cgr.dev/chainguard/wolfi-base@sha256:") for name in checked))
        self.assertIn(["docker", "compose", "build", "--pull"], self.actions)

    def test_only_checked_images_can_be_started(self):
        self.assertEqual(self.execute("--deploy"), 0)
        self.assertEqual(self.actions[-1], ["docker", "compose", "up", "-d", "--no-build", "--pull", "never"])
        self.assertEqual(sum("up" in a for a in self.actions), 1)

    def test_replaced_image_cannot_be_started(self):
        self.retag = True
        self.assertNotEqual(self.execute("--deploy"), 0)
        self.assertFalse(any("up" in a for a in self.actions))

    def test_publishers_require_lock_check_before_packaging(self):
        for platform in ("desktop", "android"):
            script = Path("deploy", f"publish-{platform}.sh").read_text()
            self.assertLess(script.index('python3 "$dir/security_gate.py"'), script.index("stage=$(mktemp"))


if __name__ == "__main__":
    unittest.main()
