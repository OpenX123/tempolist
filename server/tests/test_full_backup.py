"""完整备份的操作入口、图片隔离与拒绝恢复场景。"""
import io
import os
import sqlite3
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from zipfile import ZipFile

import boto3
import pytest
from botocore.stub import Stubber

from app import images
from app.ops import archive, service
from .conftest import SERVER, create, send
from .test_images import PNG, URL, image_ref, picture


def cli(settings, *args):
    env = dict(os.environ, DATABASE_URL=settings.database_url, IMAGE_DIR=str(settings.image_dir), IMAGE_S3_BUCKET="",
               AWS_EC2_METADATA_DISABLED="true")
    return subprocess.run([sys.executable, "-B", "-m", "app.ops", *map(str, args)], cwd=SERVER,
                          env=env, text=True, capture_output=True, timeout=30)


def destination(settings, tmp_path: Path):
    return replace(settings, database_url=f"sqlite+aiosqlite:///{tmp_path}/restored.db",
                   image_dir=tmp_path / "restored-images", image_s3_bucket="")


async def test_full_round_trip(app, make_user, tmp_path):
    src = app.state.settings = replace(app.state.settings, image_dir=tmp_path / "images")
    dst = destination(src, tmp_path)
    a, b = await make_user(), await make_user("b@example.com")
    data = picture()
    ref = (await a.client.post(URL, content=data, headers=PNG)).json()
    assert (await send(a, create("task", title="带图片的任务", images=[ref, ref])))["status"] == "applied"
    # 同一原图在另一工作区尚未关联任务，也应保留。
    assert (await b.client.post(URL, content=data, headers=PNG)).json() == ref
    path = tmp_path / "backup.tlbackup"
    saved = cli(src, "backup-full", path)
    assert saved.returncode == 0, saved.stderr
    assert path.stat().st_mode & 0o077 == 0
    original = path.read_bytes()
    assert cli(src, "backup-full", path).returncode != 0
    assert path.read_bytes() == original
    loaded = cli(dst, "restore-full", path, "--image-dir", dst.image_dir)
    assert loaded.returncode == 0, loaded.stderr
    assert (tmp_path / "restored.db").stat().st_mode & 0o077 == 0
    assert (await service.verify(src.database_url, dst.database_url))["ok"]
    for user in (a, b):
        obj = dst.image_dir / user.workspace_id / ref["id"]
        assert obj.read_bytes() == data and obj.stat().st_mode & 0o077 == 0
    assert path.read_bytes() == original

    with pytest.raises(service.Refused, match="目录"):
        await archive.restore_full(path, dst)
    other = replace(dst, image_dir=tmp_path / "another")
    with pytest.raises(service.Refused, match="目标库非空"):
        await archive.restore_full(path, other)
    assert not other.image_dir.exists()


async def test_archive_rejects_changed_image_or_manifest(app, make_user, tmp_path):
    src = app.state.settings = replace(app.state.settings, image_dir=tmp_path / "images")
    user = await make_user()
    ref = (await user.client.post(URL, content=picture(), headers=PNG)).json()
    key = f"images/{user.workspace_id}/{ref['id']}"
    await send(user, create("task", title="原图引用", images=[ref]))
    path = tmp_path / "backup.tlbackup"
    await archive.backup_full(src, path)
    dst = destination(src, tmp_path)
    with ZipFile(path) as orig:
        for member in (key, archive.CHECK):
            altered = tmp_path / "altered.tlbackup"
            with ZipFile(altered, "w") as z:
                for name in orig.namelist():
                    data = orig.read(name)
                    z.writestr(name, bytes(len(data)) if name == member else data)
            with pytest.raises(service.Refused, match="校验"):
                await archive.restore_full(altered, dst)
    assert not dst.image_dir.exists() and not (tmp_path / "restored.db").exists()

    # 即使归档内清单匹配，图片路径也必须属于本站工作区。
    with ZipFile(path) as orig, ZipFile(altered, "w") as z:
        snapshot = tmp_path / "snapshot.db"
        snapshot.write_bytes(orig.read(archive.DB))
        z.write(snapshot, archive.DB)
        z.writestr(key, orig.read(key))
        z.writestr(f"images/unrecognized/{ref['id']}", orig.read(key))
        z.writestr(archive.CHECK, archive._checksum(snapshot, z))
    with pytest.raises(service.Refused, match="工作区"):
        await archive.restore_full(altered, dst)
    assert not dst.image_dir.exists() and not (tmp_path / "restored.db").exists()


async def test_storage_backup_script_keeps_database_on_missing_image(app, make_user, tmp_path):
    # 仅替换容器入口，完整运行部署脚本和 CLI，试恢复固定到临时磁盘。
    src = app.state.settings = replace(app.state.settings, image_dir=tmp_path / "images")
    user = await make_user()
    ref = (await user.client.post(URL, content=picture(), headers=PNG)).json()
    await send(user, create("task", title="离线图片", images=[ref]))
    docker = tmp_path / "docker"
    docker.write_text('#!/bin/sh\nset -eu\n[ "$1 $2 $3 $4" = "compose exec -T app" ]\nshift 4\ncd "$SERVER"\nexec "$@"\n')
    docker.chmod(0o700)
    out = tmp_path / "out"
    env = dict(os.environ, TMPDIR=str(tmp_path), SERVER=str(SERVER), BACKUP_DIR=str(out), PYTHONDONTWRITEBYTECODE="1",
               DATABASE_URL=src.database_url, IMAGE_DIR=str(src.image_dir), IMAGE_S3_BUCKET="",
               PATH=os.pathsep.join((str(tmp_path), str(Path(sys.executable).parent), os.environ["PATH"])))

    def run():
        return subprocess.run(["sh", str(SERVER.parent / "deploy/backup.sh")], env=env,
                              text=True, capture_output=True, timeout=60)

    result = run()
    assert result.returncode == 0, result.stderr
    full, = out.glob("*.tlbackup")
    os.utime(full, (1, 1))
    (src.image_dir / user.workspace_id / ref["id"]).unlink()
    failed = run()
    assert failed.returncode != 0 and "应急" in failed.stderr and "备份成功" not in failed.stdout
    assert list(out.glob("*.tlbackup")) == [full] and full.stat().st_mtime == 1
    emergency, = out.glob("*.db-only.tldb")
    assert emergency.stat().st_mode & 0o077 == 0
    with sqlite3.connect(emergency) as db:
        assert db.execute("SELECT title FROM tasks").fetchone() == ("离线图片",)


async def test_s3_full_backup_checks_empty_bucket_and_reads_back(app, make_user, tmp_path, monkeypatch):
    src = replace(app.state.settings, image_s3_bucket="from-bucket")
    dst = replace(destination(src, tmp_path), image_s3_bucket="to-bucket")
    user = await make_user()
    data = picture()
    ref = image_ref(data)
    await send(user, create("task", title="对象存储", images=[ref]))
    key = f"{user.workspace_id}/{ref['id']}"
    path = tmp_path / "backup.tlbackup"
    client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
    monkeypatch.setattr(images, "_s3", lambda: client)
    with Stubber(client) as stub:
        stub.add_response("list_objects_v2", {"Contents": [{"Key": key, "Size": len(data)}]},
                          {"Bucket": "from-bucket", "Prefix": user.workspace_id + "/"})
        stub.add_response("get_object", {"Body": io.BytesIO(data)}, {"Bucket": "from-bucket", "Key": key})
        await archive.backup_full(src, path)
        check = {"Bucket": "to-bucket", "MaxKeys": 1}
        stub.add_response("list_objects_v2", {"Contents": [{"Key": "existing"}]}, check)
        with pytest.raises(service.Refused, match="非空"):
            await archive.restore_full(path, dst)
        for read_back in (b"corrupt", data):
            stub.add_response("list_objects_v2", {}, check)
            stub.add_response("put_object", {}, {"Bucket": "to-bucket", "Key": key, "Body": data,
                                                 "ContentType": "image/png", "IfNoneMatch": "*"})
            stub.add_response("get_object", {"Body": io.BytesIO(read_back)}, {"Bucket": "to-bucket", "Key": key})
            if read_back == data:
                await archive.restore_full(path, dst)
            else:
                with pytest.raises(service.Refused, match="恢复失败"):
                    await archive.restore_full(path, dst)
                with sqlite3.connect(tmp_path / "restored.db") as db:
                    assert db.execute("SELECT COUNT(*) FROM users").fetchone() == (0,)
        stub.assert_no_pending_responses()
    assert (await service.verify(src.database_url, dst.database_url))["ok"]
