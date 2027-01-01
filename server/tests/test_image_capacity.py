"""图片存量、配额和延迟回收。"""
import asyncio
import os
import sys
from dataclasses import replace
from datetime import UTC, datetime
from subprocess import run
from time import time
from uuid import uuid4

import boto3
import pytest
from botocore.stub import Stubber

from app import image_gc, images
from app.core.config import Settings
from app.core.util import now_iso
from app.models import History, ImportChunk, ImportJob
from app.ops.service import Refused
from .conftest import create, patch, send
from .test_images import PNG, URL, image_ref, picture


async def test_space_is_per_workspace_and_counts_existing_files(app, make_user, tmp_path, monkeypatch, caplog):
    first, second = await make_user(), await make_user("second@example.com")
    data = picture()
    old = b"legacy"
    folder = tmp_path / first.workspace_id
    folder.mkdir()
    (folder / image_ref(old)["id"]).write_bytes(old)
    monkeypatch.setenv("IMAGE_QUOTA_BYTES", str(len(data)))
    app.state.settings = replace(Settings.from_env(), image_dir=tmp_path, image_s3_bucket="")
    refused = await first.client.post(URL, content=data, headers=PNG)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "image_quota"
    assert len(list(folder.iterdir())) == 1
    caplog.clear()
    assert (await second.client.post(URL, content=data, headers=PNG)).json() == image_ref(data)
    assert "image_quota warning" in caplog.text
    # 降低配额后，原文件仍能读取、重复上传，新文件不能入库。
    monkeypatch.setenv("IMAGE_QUOTA_BYTES", "1")
    app.state.settings = replace(Settings.from_env(), image_dir=tmp_path, image_s3_bucket="")
    assert (await second.client.get(f"{URL}/{image_ref(data)['id']}")).content == data
    assert (await second.client.post(URL, content=data, headers=PNG)).json() == image_ref(data)


@pytest.mark.parametrize("setting", ["image_quota_bytes", "image_retention_days"])
def test_invalid_limit_is_rejected(setting):
    with pytest.raises(ValueError):
        replace(Settings(), **{setting: 0})


async def test_quota_is_serialized_across_uploads(app, make_user, tmp_path):
    first, second = picture(), picture("JPEG")
    app.state.settings = replace(app.state.settings, image_dir=tmp_path, image_quota_bytes=max(len(first), len(second)))
    # 放开进程内信号量，验证不同请求间的计量互斥。
    app.state.image_upload = asyncio.Semaphore(2)
    user = await make_user()
    results = await asyncio.gather(user.client.post(URL, content=first, headers=PNG),
                                   user.client.post(URL, content=second, headers={"Content-Type": "image/jpeg"}))
    assert sorted(r.status_code for r in results) == [200, 409]
    assert len(list((tmp_path / user.workspace_id).iterdir())) == 1


async def test_logout_during_upload_cancels_storage(app, make_user, tmp_path):
    app.state.settings = replace(app.state.settings, image_dir=tmp_path)
    user = await make_user()

    async def chunks():
        data = picture()
        yield data[:12]
        assert (await user.client.post("/api/v2/auth/logout")).status_code == 204
        yield data[12:]

    assert (await user.client.post(URL, content=chunks(), headers=PNG)).status_code == 401
    assert not (tmp_path / user.workspace_id).exists()


async def test_quota_pages_and_gc_on_s3(app, make_user, tmp_path, monkeypatch):
    user = await make_user()
    workspace, bucket = user.workspace_id, "private"
    settings = app.state.settings = replace(app.state.settings, image_s3_bucket=bucket, image_quota_bytes=len(picture()))
    client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
    monkeypatch.setattr(images, "_s3", lambda: client)
    key = f"{workspace}/{'1' * 64}"
    args = {"Bucket": bucket, "Prefix": workspace + "/"}
    obj = {"Key": key, "Size": 20, "LastModified": datetime(2021, 1, 1, tzinfo=UTC)}
    plan = tmp_path / "plan"
    with Stubber(client) as stub:
        stub.add_response("list_objects_v2", {"IsTruncated": True, "NextContinuationToken": "page2"}, args)
        stub.add_response("list_objects_v2", {"IsTruncated": False, "Contents": [obj]}, args | {"ContinuationToken": "page2"})
        assert (await user.client.post(URL, content=picture(), headers=PNG)).status_code == 409
        stub.add_client_error("list_objects_v2", "AccessDenied", "private", expected_params=args)
        assert (await user.client.post(URL, content=picture(), headers=PNG)).status_code == 503
        for _ in range(2):
            stub.add_response("list_objects_v2", {"IsTruncated": False, "Contents": [obj]}, args)
        stub.add_response("delete_object", {}, {"Bucket": bucket, "Key": key})
        assert (await image_gc.collect(settings, plan=plan))["deleted"] == 0
        monkeypatch.setattr(image_gc, "time", lambda: time() + (settings.image_retention_days + 1) * 86400)
        assert (await image_gc.collect(settings, apply=plan))["deleted"] == 1
        stub.assert_no_pending_responses()


async def test_gc_preview_is_read_only_and_new_plan_cannot_delete(app, make_user, tmp_path):
    folder = tmp_path / "private"
    app.state.settings = replace(app.state.settings, image_dir=folder)
    user = await make_user()
    data = picture()
    ref = (await user.client.post(URL, content=data, headers=PNG)).json()
    original = folder / user.workspace_id / ref["id"]
    os.utime(original, (1, 1))
    plan = tmp_path / "plan.json"

    def invoke(*args):
        return run([sys.executable, "-B", "-m", "app.image_gc", *args], capture_output=True, text=True,
                   env={**os.environ, "DATABASE_URL": app.state.settings.database_url,
                        "IMAGE_DIR": str(folder), "IMAGE_S3_BUCKET": ""})

    preview = invoke()
    assert preview.returncode == 0 and '"candidates": 1' in preview.stdout
    assert original.read_bytes() == data
    assert invoke("--plan", plan).returncode == 0
    assert plan.stat().st_mode & 0o077 == 0
    assert invoke("--plan", plan).returncode != 0
    assert invoke("--apply", plan).returncode != 0
    assert original.read_bytes() == data


async def test_gc_rechecks_references_and_uploads(app, make_user, tmp_path, monkeypatch):
    settings = app.state.settings = replace(app.state.settings, image_dir=tmp_path)
    user = await make_user()
    folder = tmp_path / user.workspace_id
    folder.mkdir()
    # 分别准备回收站、历史、增量、导入、未用和重传的原件。
    refs = []
    for data in (b"trash", b"history", b"delta", b"import", b"unused", picture()):
        ref = image_ref(data)
        refs.append(ref)
        (folder / ref["id"]).write_bytes(data)
        os.utime(folder / ref["id"], (1, 1))
    plan = tmp_path / "plan"
    assert (await image_gc.collect(settings, plan=plan))["candidates"] == 6
    other = replace(settings, image_dir=tmp_path / "elsewhere")
    with pytest.raises(Refused, match="不符"):
        await image_gc.collect(other, apply=plan)

    task = (await send(user, create("task", title="任务", images=[refs[2]])))["changes"][0]["data"]
    assert (await send(user, patch("task", task, images=[refs[0]], deleted_at=now_iso())))["status"] == "applied"
    async with app.state.db.write() as s:
        stamp = now_iso()
        s.add(History(id=str(uuid4()), workspace_id=user.workspace_id, task_id=task["id"], version=1, seq=2,
                      action="edit", detail={"before": {"images": [refs[1]]}}, created_at=stamp, updated_at=stamp))
        job = ImportJob(id=str(uuid4()), workspace_id=user.workspace_id, source_id=str(uuid4()), status="staging",
                        manifest={}, created_at=stamp, updated_at=stamp)
        s.add(job)
        await s.flush()
        s.add(ImportChunk(job_id=job.id, n=0, data=[{"data": {"images": [refs[3]]}}]))
    assert (await user.client.post(URL, content=picture(), headers=PNG)).status_code == 200
    monkeypatch.setattr(image_gc, "time", lambda: time() + (settings.image_retention_days + 1) * 86400)
    assert (await image_gc.collect(settings, apply=plan))["deleted"] == 1
    assert {p.name for p in folder.iterdir()} == {r["id"] for r in refs} - {refs[4]["id"]}
    assert (await image_gc.collect(settings, apply=plan))["deleted"] == 0
