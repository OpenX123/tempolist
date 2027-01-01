"""完整备份。不压缩原图，逐个校验，不将归档内的路径直接交给文件系统。"""
import hashlib
import json
import re
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_STORED, BadZipFile, ZipFile

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import HTTPException

from .. import images
from ..core.config import Settings
from ..sync.schema import IMAGE_LIMIT
from . import service
from .service import Refused

DB = "database.tldb"
CHECK = "sha256"
WORKSPACE = re.compile("[A-Za-z0-9_-]{1,36}")


def _workspaces(snapshot: Path) -> set[str]:
    with closing(sqlite3.connect(snapshot)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise Refused("数据库完整性检查未通过")
        ids = {w for w, in db.execute("SELECT id FROM workspaces")}
        if any(not WORKSPACE.fullmatch(w) for w in ids):
            raise Refused("工作区编号无效")
        return ids


def _check_refs(snapshot: Path, bundle: ZipFile):
    # 同一原图可以在多个任务中使用。只认当前工作区内的文件，含回收站里的任务。
    with closing(sqlite3.connect(snapshot)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        for workspace, refs in db.execute("SELECT workspace_id, images FROM tasks WHERE images != '[]'"):
            for ref in json.loads(refs):
                try:
                    item = bundle.getinfo(f"images/{workspace}/{ref['id']}")
                except KeyError:
                    raise Refused("有任务缺少原图") from None
                if item.file_size != ref["size"]:
                    raise Refused("任务图片大小与原图不符")


def _checksum(snapshot: Path, bundle: ZipFile) -> bytes:
    # 图片文件名已包含内容摘要。再绑定数据库内容与完整文件清单，检出缺失的未引用原图。
    with snapshot.open("rb") as f:
        h = hashlib.file_digest(f, "sha256")
    for name in sorted(bundle.namelist()):
        if name != CHECK:
            h.update(name.encode() + b"\0")
    return h.hexdigest().encode()


async def backup_full(settings: Settings, out: Path):
    emergency = out.with_suffix(".db-only.tldb")
    if out.exists() or out.is_symlink() or emergency.exists() or emergency.is_symlink():
        raise Refused("备份目标已存在，不覆盖原有文件")
    with TemporaryDirectory(dir=out.parent) as d:
        snapshot, part = Path(d) / DB, Path(d) / "full.zip"
        await service.backup(settings.database_url, snapshot)
        try:
            part.touch(mode=0o600)
            with ZipFile(part, "w") as bundle:
                bundle.write(snapshot, DB)
                for workspace in _workspaces(snapshot):
                    for key, _ in images.iter_images(settings, workspace):
                        data = images._read(settings, workspace, key).body
                        bundle.writestr(f"images/{workspace}/{key}", data)
                _check_refs(snapshot, bundle)
                bundle.writestr(CHECK, _checksum(snapshot, bundle))
        except Exception as exc:
            # 原图不可用也保留同一时点的私有数据库快照，绝不将其作为完整备份发布。
            service.publish(snapshot, emergency)
            reason = str(exc) if isinstance(exc, Refused) else type(exc).__name__
            raise Refused(f"完整备份失败（{reason}），仅保存数据库应急副本 {emergency.name}") from None
        service.publish(part, out)


def _unpack(path: Path, snapshot: Path, stage: Path):
    with ZipFile(path) as bundle:
        entries = bundle.infolist()
        if len(set(bundle.namelist())) != len(entries) or any(
            i.orig_filename != i.filename or i.compress_type != ZIP_STORED or i.compress_size != i.file_size or i.flag_bits & 1
            for i in entries
        ):
            raise Refused("备份内有重复或不支持的文件")
        with bundle.open(DB) as src, snapshot.open("xb") as dst:
            shutil.copyfileobj(src, dst)
        if bundle.getinfo(CHECK).file_size != 64 or bundle.read(CHECK) != _checksum(snapshot, bundle):
            raise Refused("数据库或文件清单校验失败")
        workspaces = _workspaces(snapshot)
        _check_refs(snapshot, bundle)
        for info in entries:
            if info.filename in (DB, CHECK):
                continue
            area, workspace, key = info.filename.split("/")
            if area != "images" or workspace not in workspaces or not images.OBJECT_ID.fullmatch(key):
                raise Refused("备份含未知工作区或无效图片路径")
            if not 0 < info.file_size <= IMAGE_LIMIT:
                raise Refused("图片大小超出限制")
            data = bundle.read(info)
            if hashlib.sha256(data).hexdigest() != key:
                raise Refused("图片摘要校验失败")
            images._write_local(stage / workspace / key, data)


def _install(stage: Path, dst: Settings):
    if not dst.image_s3_bucket:
        stage.rename(dst.image_dir)
        return
    client, bucket = images._s3(), dst.image_s3_bucket
    first = client.list_objects_v2(Bucket=bucket, MaxKeys=1)
    if first.get("Contents") or first.get("IsTruncated"):
        raise Refused("图片目标桶非空")
    for obj in stage.glob("*/*"):
        workspace, key = obj.parent.name, obj.name
        data = obj.read_bytes()
        client.put_object(Bucket=bucket, Key=f"{workspace}/{key}", Body=data,
                          ContentType=images._mime(data, decode=False), IfNoneMatch="*")
        # 读回并按对象键重新校验。失败时保留隔离桶用于排查，绝不批量删除桶中内容。
        images._read(dst, workspace, key)


async def restore_full(path: Path, dst: Settings):
    local = not dst.image_s3_bucket
    if local and (dst.image_dir.is_symlink() or dst.image_dir.exists() and
                  (not dst.image_dir.is_dir() or any(dst.image_dir.iterdir()))):
        raise Refused("图片目标目录必须为空，不能使用符号链接")
    try:
        if local:
            dst.image_dir.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with TemporaryDirectory(dir=dst.image_dir.parent if local else None) as d:
            snapshot, stage = Path(d) / DB, Path(d) / "images"
            stage.mkdir(mode=0o700)
            _unpack(path, snapshot, stage)
            await service.restore(snapshot, dst.database_url, install_images=lambda: _install(stage, dst))
    except (BadZipFile, KeyError, ValueError, TypeError, sqlite3.Error, OSError, BotoCoreError, ClientError, HTTPException) as exc:
        raise Refused(f"完整恢复失败（{type(exc).__name__}），请检查备份和目标存储") from None
