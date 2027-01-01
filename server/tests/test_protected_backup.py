"""隔离调用主机备份脚本。替换 Docker 和 AWS CLI，公钥加解密由真实 age 完成。"""
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest

from .conftest import SERVER, create, send
from .test_images import PNG, URL, picture

SCRIPT = SERVER.parent / "deploy/backup.sh"
needs_age = pytest.mark.skipif(not (shutil.which("age") and shutil.which("age-keygen")), reason="未安装 age")


def executable(path, body):
    path.write_text("#!/bin/sh\nset -eu\n" + body)
    path.chmod(0o700)


@pytest.fixture
def host(tmp_path):
    # 所有凭据均在临时目录现场生成，子进程不继承主机的云、邮件、站点配置。
    executable(tmp_path / "docker", 'printf "simulated backup"\nexit "${DOCKER_STATUS:-0}"\n')
    executable(tmp_path / "aws", """
[ "$1 $2" = "s3 cp" ]
case "$3" in
  s3://fake-bucket/site/*.age)
    [ "$4" = "-" ]
    cat "$TMPDIR/remote"
    exit "${READ_STATUS:-0}";;
  *.age)
    [ "${AWS_FAIL:-}" != 1 ]
    cp "$3" "$TMPDIR/remote"
    if [ "${DAMAGED:-}" = 1 ]; then echo bad >> "$TMPDIR/remote"; fi;;
  *) exit 1;;
esac
""")
    yield dict(TMPDIR=str(tmp_path), BACKUP_DIR=str(tmp_path / "out"), SERVER=str(SERVER),
               AWS_EC2_METADATA_DISABLED="true", PYTHONDONTWRITEBYTECODE="1",
               PATH=os.pathsep.join((str(tmp_path), str(Path(sys.executable).parent), os.environ["PATH"])))
    (tmp_path / "identity").unlink(missing_ok=True)


def run(host, *args, **env):
    return subprocess.run(["sh", str(SCRIPT), *map(str, args)], env=host | env, timeout=60,
                          text=True, capture_output=True)


def setup_encryption(host, tmp_path):
    private = tmp_path / "identity"
    public = tmp_path / "recipients"
    subprocess.run(["age-keygen", "-o", private], check=True, capture_output=True)
    with public.open("xb") as f:
        subprocess.run(["age-keygen", "-y", private], check=True, stdout=f, stderr=subprocess.PIPE)
    host.update(BACKUP_AGE_RECIPIENTS=str(public))
    return dict(BACKUP_AGE_IDENTITY=str(private))


def test_monitor_and_fail_closed(host, tmp_path):
    out = tmp_path / "out"
    stale = run(host, "check")
    assert stale.returncode and "backup_stale" in stale.stderr
    for options in [dict(BACKUP_S3_URI="s3://fake-bucket/site"), dict(BACKUP_AGE_RECIPIENTS=""),
                    dict(BACKUP_AGE_RECIPIENTS=str(tmp_path / "missing")), dict(DOCKER_STATUS="7")]:
        failure = run(host, **options)
        assert failure.returncode and "backup_failed" in failure.stderr
        assert not list(out.glob("tempolist-*"))
    assert run(host).returncode == run(host, "check").returncode == 0
    marker = out / ".last-success"
    marker.write_text("1\n" + marker.read_text().split("\n", 1)[1])
    assert run(host, "check").returncode
    assert run(host, "drill", tmp_path / "missing").returncode


@needs_age
def test_age_error_never_downgrades_to_plaintext(host, tmp_path):
    invalid = tmp_path / "invalid"
    invalid.write_text("unrecognized recipient")
    assert run(host, BACKUP_AGE_RECIPIENTS=str(invalid)).returncode
    assert run(host).returncode
    assert not list((tmp_path / "out").glob("tempolist-*"))


@needs_age
def test_cloud_failure_never_publishes_plaintext_or_prunes(host, tmp_path):
    setup_encryption(host, tmp_path)
    out = tmp_path / "out"
    out.mkdir()
    old = out / "tempolist-old.tlbackup.age"
    old.write_bytes(b"previous")
    os.utime(old, (1, 1))
    host["BACKUP_S3_URI"] = "s3://fake-bucket/site"
    for option in ["DAMAGED", "AWS_FAIL", "READ_STATUS"]:
        assert run(host, **{option: "1"}).returncode
        assert run(host, "check").returncode and old.exists()
    assert len(list(out.glob("*.age"))) == 4
    assert not list(out.glob("*.tlbackup"))
    assert run(host, DOCKER_STATUS="7").returncode
    assert len(list(out.glob("*.age"))) == 4
    assert run(host).returncode == run(host, "check").returncode == 0
    assert not old.exists()
    assert run(host, "check", BACKUP_S3_URI="s3://other").returncode
    host.pop("BACKUP_S3_URI")
    assert run(host).returncode
    host.pop("BACKUP_AGE_RECIPIENTS")
    assert run(host).returncode and not list(out.glob("*.tlbackup"))


@needs_age
async def test_encrypted_roundtrip_and_emergency(host, tmp_path, app, make_user):
    src = app.state.settings = replace(app.state.settings, image_dir=tmp_path / "images")
    user = await make_user()
    ref = (await user.client.post(URL, content=picture(), headers=PNG)).json()
    await send(user, create("task", title="演练用图片", images=[ref]))
    executable(tmp_path / "docker", """
[ "$1 $2 $3 $4" = "compose exec -T app" ]
shift 4
cd "$SERVER"
exec "$@"
""")
    host.update(DATABASE_URL=src.database_url, IMAGE_DIR=str(src.image_dir))
    for name in ("PGHOST", "PGPORT"):
        if name in os.environ:
            host[name] = os.environ[name]
    identity = setup_encryption(host, tmp_path)
    host["BACKUP_S3_URI"] = "s3://fake-bucket/site"
    ok = run(host)
    assert ok.returncode == 0, ok.stderr
    out = tmp_path / "out"
    full, = out.glob("*.tlbackup.age")
    assert full.stat().st_mode & 0o077 == 0
    assert full.read_bytes().startswith(b"age-encryption.org/") and full.read_bytes() == (tmp_path / "remote").read_bytes()
    assert run(host, "drill", full, **identity).returncode == 0
    assert run(host, "drill", full).returncode
    damaged = tmp_path / "bad.tlbackup.age"
    damaged.write_bytes(full.read_bytes()[:-1])
    assert run(host, "drill", damaged, **identity).returncode
    legacy = tmp_path / "legacy.tlbackup"
    subprocess.run(["age", "-d", "-i", identity["BACKUP_AGE_IDENTITY"], "-o", legacy, full],
                   capture_output=True, check=True)
    assert run(host, "drill", legacy).returncode == 0
    (src.image_dir / user.workspace_id / ref["id"]).unlink()
    marker = (out / ".last-success").read_bytes()
    failed = run(host)
    assert failed.returncode and "应急" in failed.stderr and "backup_failed" in failed.stderr
    emergency, = out.glob("*.db-only.tldb.age")
    assert emergency.read_bytes() == (tmp_path / "remote").read_bytes()
    assert run(host, "drill", emergency, **identity).returncode == 0
    assert (out / ".last-success").read_bytes() == marker
    assert not list(out.glob("*.tldb")) and not list(out.glob("*.tlbackup"))
    assert not list(tmp_path.glob("backup.*"))
