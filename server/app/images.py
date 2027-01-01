"""任务图片只接受登录会话，引用不包含路径、对象存储地址或访问凭据。"""
import asyncio
import hashlib
import io
import logging
import os
import re
import tempfile
from collections.abc import Iterator
from contextlib import asynccontextmanager, closing
from functools import lru_cache
from pathlib import Path
from typing import Annotated

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import APIRouter, Depends, Path as PathParam, Request, Response
from PIL import Image
from pillow_heif import register_heif_opener
from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from .core.config import Settings
from .core.security import Identity, current, fail, lock_identity
from .models import Workspace
from .sync.schema import IMAGE_LIMIT

router = APIRouter(prefix="/api/v2/images", tags=["images"])
log = logging.getLogger("uvicorn.error")
OBJECT_ID = re.compile("[0-9a-f]{64}")
FORMATS = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp",
           "GIF": "image/gif", "HEIF": "image/heic"}
register_heif_opener(thumbnails=False, depth_images=False)


@asynccontextmanager
async def lifespan(app):
    # 大图解码需要额外的内存，限制每个进程同时读取的请求数。
    app.state.image_upload = asyncio.Semaphore(1)
    app.state.image_download = asyncio.Semaphore(4)
    yield


def _mime(data: bytes, decode: bool) -> str:
    try:
        with Image.open(io.BytesIO(data), formats=list(FORMATS)) as image:
            if image.width * image.height > 50_000_000:
                fail(413, "image_pixels", "图片不能超过 5000 万像素")
            if decode:
                image.load()
            if image.format == "HEIF" and data[8:12] in (b"mif1", b"msf1"):
                return "image/heif"
            return FORMATS[image.format]
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError, EOFError):
        fail(415, "invalid_image", "图片损坏或格式不受支持")


@lru_cache(maxsize=1)
def _s3():
    # 凭据与自定义端点只从服务端 SDK 的标准配置链读取。
    from boto3 import Session
    from botocore.config import Config

    return Session().client("s3", config=Config(
        connect_timeout=5, read_timeout=30, retries={"max_attempts": 2},
        request_checksum_calculation="when_required", response_checksum_validation="when_required",
    ))


def _write_local(path: Path, data: bytes):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.close()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def inventory(settings: Settings, workspace: str) -> Iterator[tuple[str, int, float | None]]:
    """只枚举一个工作区内的原图，按真实大小计量。最后写入时间仅供回收时复核。"""
    if not re.fullmatch("[A-Za-z0-9_-]{1,36}", workspace):
        raise ValueError("工作区编号无效")
    if settings.image_s3_bucket:
        prefix = workspace + "/"
        pages = _s3().get_paginator("list_objects_v2").paginate(Bucket=settings.image_s3_bucket, Prefix=prefix)
        for page in pages:
            if page.get("IsTruncated") and not page.get("NextContinuationToken"):
                raise ValueError("图片存储未返回完整清单")
            for obj in page.get("Contents", []):
                digest = obj["Key"].removeprefix(prefix)
                if OBJECT_ID.fullmatch(digest) and obj["Key"].startswith(prefix):
                    modified = obj.get("LastModified")
                    yield digest, obj["Size"], modified.timestamp() if modified else None
        return
    folder = settings.image_dir / workspace
    if folder.is_symlink():
        raise ValueError("图片目录不能是符号链接")
    try:
        entries = os.scandir(folder)
    except FileNotFoundError:
        return
    with entries:
        for entry in entries:
            if OBJECT_ID.fullmatch(entry.name):
                if not entry.is_file(follow_symlinks=False):
                    raise ValueError("图片必须为普通文件")
                stat = entry.stat(follow_symlinks=False)
                yield entry.name, stat.st_size, stat.st_mtime


def iter_images(settings: Settings, workspace: str) -> Iterator[tuple[str, int]]:
    for digest, size, _ in inventory(settings, workspace):
        yield digest, size


def _validate(data: bytes, declared: str) -> str:
    mime = _mime(data, decode=True)
    if declared != mime and {declared, mime} != {"image/heic", "image/heif"}:
        fail(415, "invalid_image", "图片内容与声明格式不符")
    return mime


def _store(settings: Settings, workspace: str, data: bytes, mime: str) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    used = previous = 0
    for name, size in iter_images(settings, workspace):
        used += size
        if name == digest:
            previous = size
    limit = settings.image_quota_bytes
    total = used - previous + len(data)
    if total > max(limit, used):
        log.warning("image_quota exceeded workspace=%s used=%d limit=%d", workspace, used, limit)
        fail(409, "image_quota", "图片存储空间不足，请联系管理员")
    key = f"{workspace}/{digest}"
    if settings.image_s3_bucket:
        _s3().put_object(Bucket=settings.image_s3_bucket, Key=key, Body=data, ContentType=mime)
    else:
        _write_local(settings.image_dir / key, data)
    if total * 10 >= limit * 9:
        log.warning("image_quota warning workspace=%s used=%d limit=%d", workspace, total, limit)
    return {"id": digest, "size": len(data), "type": mime}


def _read(settings: Settings, workspace: str, digest: str) -> Response:
    key = f"{workspace}/{digest}"
    try:
        if settings.image_s3_bucket:
            result = _s3().get_object(Bucket=settings.image_s3_bucket, Key=key)
            with closing(result["Body"]) as body:
                data = body.read(IMAGE_LIMIT + 1)
        else:
            with (settings.image_dir / key).open("rb") as f:
                data = f.read(IMAGE_LIMIT + 1)
    except FileNotFoundError:
        fail(404, "image_missing", "图片不存在")
    except ClientError as exc:
        if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
            fail(404, "image_missing", "图片不存在")
        raise
    if len(data) > IMAGE_LIMIT or hashlib.sha256(data).hexdigest() != digest:
        fail(503, "image_corrupt", "图片数据损坏，请重新上传")
    return Response(data, media_type=_mime(data, decode=False))


async def _storage(fn, *args):
    try:
        return await run_in_threadpool(fn, *args)
    except (OSError, BotoCoreError, ClientError, ValueError):
        fail(503, "image_unavailable", "图片存储暂不可用，请稍后重试")


@router.post("")
async def upload(request: Request, me: Identity = Depends(current)):
    mime = request.headers.get("content-type", "").split(";")[0].lower().strip()
    if mime not in FORMATS.values() and mime != "image/heif":
        fail(415, "invalid_image", "请上传 JPEG、PNG、WebP、GIF、HEIC 或 HEIF 图片")
    state = request.app.state
    async with state.image_upload:
        data = bytearray()
        try:
            async with asyncio.timeout(120):
                async for chunk in request.stream():
                    if len(data) + len(chunk) > IMAGE_LIMIT:
                        fail(413, "image_too_large", "单张图片不能超过 20 MB")
                    data.extend(chunk)
        except TimeoutError:
            fail(408, "image_timeout", "图片上传超时，请重试")
        raw = bytes(data)
        mime = await _storage(_validate, raw, mime)
        # 读取正文和解码不占用数据库锁。计量和落盘与回收使用同一把锁，跨进程也不能重复占用剩余配额。
        async with state.db.write() as s:
            await lock_identity(s, me)  # 长时间上传期间可能已退出或停用。
            await s.execute(select(Workspace.id).where(Workspace.id == me.workspace.id).with_for_update())
            return await _storage(_store, state.settings, me.workspace.id, raw, mime)


@router.get("/{digest}")
async def download(digest: Annotated[str, PathParam(pattern="^[0-9a-f]{64}$")],
                   request: Request, me: Identity = Depends(current)):
    state = request.app.state
    async with state.image_download:
        return await _storage(_read, state.settings, me.workspace.id, digest)
