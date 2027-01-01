"""任务图片的二进制接口、同步引用、旧版备份兼容。"""
import asyncio
import hashlib
import io
import sqlite3
from dataclasses import replace

import boto3
import pytest
from botocore.stub import Stubber
from PIL import Image
from pydantic import ValidationError

from app import images
from app.core.config import Settings
from app.ops.service import restore
from app.sync.schema import IMAGE_LIMIT, TaskData
from app.transfer import merge
from .conftest import create, migrate, patch, send, stamp

URL = "/api/v2/images"
PNG = {"Content-Type": "image/png"}


def picture(fmt="PNG"):
    f = io.BytesIO()
    Image.new("RGB", (8, 8), "blue").save(f, fmt)
    return f.getvalue()


def image_ref(data):
    return {"id": hashlib.sha256(data).hexdigest(), "size": len(data), "type": "image/png"}


def test_settings(monkeypatch, tmp_path):
    monkeypatch.setenv("IMAGE_S3_BUCKET", "private")
    monkeypatch.setenv("IMAGE_DIR", str(tmp_path))
    config = Settings.from_env()
    assert config.image_s3_bucket == "private" and config.image_dir == tmp_path


async def test_local(app, make_user, http, tmp_path):
    app.state.settings = replace(app.state.settings, image_dir=tmp_path)
    user, other = await make_user(), await make_user("b@example.com")
    data = picture()
    ref = image_ref(data)
    url = f"{URL}/{ref['id']}"
    assert (await http.post(URL, content=data, headers=PNG)).status_code == 401
    assert (await http.get(url)).status_code == 401
    for _ in range(2):
        assert (await user.client.post(URL, content=data, headers=PNG)).json() == ref
    assert (await other.client.get(url)).status_code == 404
    assert (await user.client.get(f"{URL}/not-an-id")).status_code == 422
    response = await user.client.get(url)
    assert response.content == data and response.headers["content-type"] == "image/png"
    assert response.headers["cache-control"] == "no-store" and response.headers["x-content-type-options"] == "nosniff"
    folder = tmp_path / user.workspace_id
    assert list(folder.iterdir()) == [folder / ref["id"]]
    (folder / ref["id"]).write_bytes(b"broken")
    assert (await user.client.get(url)).status_code == 503


@pytest.mark.parametrize("fmt, mime", images.FORMATS.items())
def test_formats(fmt, mime):
    assert images._mime(picture(fmt), True) == mime


async def test_upload_rejections(app, make_user, tmp_path):
    directory = tmp_path / "images"
    app.state.settings = replace(app.state.settings, image_dir=directory)
    client = (await make_user()).client
    for data, mime in [(picture(), "image/svg+xml"), (b"<svg/>", "image/png"), (picture(), "image/jpeg"),
                       (picture()[:30], "image/png"), (b"", "image/png")]:
        assert (await client.post(URL, content=data, headers={"Content-Type": mime})).status_code == 415

    async def chunks():
        yield bytes(IMAGE_LIMIT)
        yield b"x"

    assert (await client.post(URL, content=chunks(), headers=PNG)).status_code == 413
    assert not directory.exists()


async def test_s3(app, make_user, monkeypatch):
    app.state.settings = replace(app.state.settings, image_s3_bucket="private")
    client = boto3.client("s3", region_name="us-east-1", aws_access_key_id="test", aws_secret_access_key="test")
    monkeypatch.setattr(images, "_s3", lambda: client)
    user = await make_user()
    data = picture()
    ref = image_ref(data)
    url = f"{URL}/{ref['id']}"
    args = {"Bucket": "private", "Key": f"{user.workspace_id}/{ref['id']}"}
    with Stubber(client) as stub:
        stub.add_response("list_objects_v2", {"Contents": [], "IsTruncated": False},
                          {"Bucket": "private", "Prefix": user.workspace_id + "/"})
        stub.add_response("put_object", {}, args | {"Body": data, "ContentType": "image/png"})
        stub.add_response("get_object", {"Body": io.BytesIO(data)}, args)
        stub.add_client_error("get_object", "NoSuchKey", expected_params=args)
        stub.add_client_error("get_object", "AccessDenied", "private provider details", expected_params=args)
        assert (await user.client.post(URL, content=data, headers=PNG)).json() == ref
        assert (await user.client.get(url)).content == data
        assert (await user.client.get(url)).status_code == 404
        error = await user.client.get(url)
        assert error.status_code == 503 and "private" not in error.text
        stub.assert_no_pending_responses()


def test_reference_limits_and_digest():
    ref = image_ref(picture())
    task = stamp() | {"title": "图片"}
    legacy = merge.clean("task", task)
    assert legacy.pop("images") == []
    assert merge.item_digest(legacy) == merge.item_digest(legacy | {"images": []})
    assert merge.item_digest(legacy) != merge.item_digest(legacy | {"images": [ref]})
    assert TaskData(**task, images=[ref] * 30)
    assert TaskData(**task, images=[ref | {"size": IMAGE_LIMIT}] * 10)
    for invalid in [[ref] * 31, [ref | {"size": IMAGE_LIMIT}] * 11, [ref | {"size": 0}],
                    [ref | {"size": IMAGE_LIMIT + 1}], [ref | {"id": "../x"}], [ref | {"type": "image/svg+xml"}]]:
        with pytest.raises(ValidationError):
            TaskData(**task, images=invalid)


async def test_sync_and_old_client(make_user):
    user = await make_user()
    ref = image_ref(picture())
    row = (await send(user, create("task", title="旧端创建")))["changes"][0]["data"]
    assert row["images"] == []
    result = await send(user, patch("task", row, images=[ref]))
    assert result["changes"][0]["data"]["images"] == [ref]
    edited = await send(user, patch("task", row, title="旧端改名"))
    assert edited["changes"][0]["data"]["images"] == [ref]
    assert (await send(user, patch("task", row, images=[ref | {"id": "0" * 64}])))["status"] == "conflict"


@pytest.mark.parametrize("version", ["0001", "0002", "0003", "0004", "0005"])
async def test_restore_older_backup(tmp_path, version):
    path = tmp_path / "legacy.db"
    await asyncio.to_thread(migrate, f"sqlite+aiosqlite:///{path}", version)
    before = path.read_bytes()
    target = tmp_path / "restored.db"
    await restore(path, f"sqlite+aiosqlite:///{target}")
    assert path.read_bytes() == before
    with sqlite3.connect(target) as db:
        assert {"images", "end_date"} <= {c[1] for c in db.execute("PRAGMA table_info(tasks)")}
        assert {"key", "expires_at", "hits"} <= {c[1] for c in db.execute("PRAGMA table_info(rate_windows)")}
        assert {"kind", "user_id", "read_at"} <= {c[1] for c in db.execute("PRAGMA table_info(security_events)")}
        assert {"admin_verified_at", "admin_confirmed_until"} <= {c[1] for c in db.execute("PRAGMA table_info(sessions)")}
