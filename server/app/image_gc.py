"""图片回收工具。默认只预览，删除前必须用同一清单再次核对。"""
import argparse
import asyncio
import json
import os
import re
import sys
from pathlib import Path
from time import time

from botocore.exceptions import BotoCoreError, ClientError
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from . import images
from .core.config import Settings
from .core.site import get_site
from .models import ChangeLog, History, ImportChunk, ImportJob, Task, Workspace
from .ops.service import Refused, _open


async def _references(s, workspace: str) -> set[str]:
    # 任务包含回收站。历史详情可嵌套旧值，宁可多保留，也不能漏掉仍可同步或恢复的原件。
    refs = set()
    for query in (
        select(Task.images).where(Task.workspace_id == workspace),
        select(History.detail).where(History.workspace_id == workspace),
        select(ChangeLog.data).where(ChangeLog.workspace_id == workspace, ChangeLog.entity.in_(("task", "history"))),
        select(ImportChunk.data).join(ImportJob).where(ImportJob.workspace_id == workspace),
    ):
        async for row in await s.stream_scalars(query):
            refs.update(re.findall(r"[0-9a-f]{64}", json.dumps(row)))
    return refs


def _delete(settings: Settings, workspace: str, digest: str):
    # 只接收重新枚举得到的对象键，清单中的字符串不能用作文件路径。
    if settings.image_s3_bucket:
        images._s3().delete_object(Bucket=settings.image_s3_bucket, Key=f"{workspace}/{digest}")
    else:
        (settings.image_dir / workspace / digest).unlink()


async def collect(settings: Settings, *, plan: Path | None = None, apply: Path | None = None) -> dict:
    """先按工作区记录无引用对象，保留期满后仅删除状态未变且仍无引用的对象。"""
    db = _open(settings.database_url)
    try:
        async with db.read() as s:
            instance = (await get_site(s))["instance_id"]
            workspaces = list(await s.scalars(select(Workspace.id).order_by(Workspace.id)))
        if not instance:
            raise Refused("未找到站点编号")
        store = "s3:" + settings.image_s3_bucket if settings.image_s3_bucket else str(settings.image_dir.resolve())
        report = {"candidates": 0, "bytes": 0, "deleted": 0}
        candidates = {}
        if apply:
            saved = json.loads(apply.read_text(encoding="utf-8"))
            if saved["instance"] != instance or saved["store"] != store:
                raise Refused("清单与当前站点或图片存储不符")
            required = max(saved["days"], settings.image_retention_days)
            if not 0 < saved["created"] <= time() - required * 86400:
                raise Refused("清单仍在保留期内")
            candidates = saved["workspaces"]

        for workspace in workspaces:
            if apply and workspace not in candidates:
                continue
            async with (db.write() if apply else db.read()) as s:
                # 提交任务使用工作区锁，暂存上传使用导入任务锁。SQLite 写事务已取得写锁。
                row = await s.get(Workspace, workspace, with_for_update=bool(apply))
                if apply:
                    marked = candidates[workspace]
                    if not row.min_seq <= marked["seq"] <= row.seq:
                        # 期间的增量已清除或发生数据库回退，无法确认曾否重新引用，保留原件。
                        continue
                    await s.execute(select(ImportJob.id).where(ImportJob.workspace_id == workspace,
                                                              ImportJob.status == "staging").with_for_update())
                refs = await _references(s, workspace)
                entries = {}
                for digest, size, modified in images.inventory(settings, workspace):
                    if digest in refs or modified is None:
                        continue
                    if apply:
                        if marked["files"].get(digest) != [size, modified] or modified >= saved["created"]:
                            continue
                        _delete(settings, workspace, digest)
                        report["deleted"] += 1
                    elif plan:
                        entries[digest] = [size, modified]
                    report["candidates"] += 1
                    report["bytes"] += size
                if entries:
                    candidates[workspace] = {"seq": row.seq, "files": entries}
        if plan:
            with os.fdopen(os.open(plan, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
                json.dump({"instance": instance, "store": store, "days": settings.image_retention_days,
                           "created": time(), "workspaces": candidates}, stream)
        return report
    finally:
        await db.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", type=Path, help="将候选图片记录到新清单，不删除")
    mode.add_argument("--apply", type=Path, help="复核保留期已满的清单并删除仍无引用的图片")
    args = parser.parse_args()
    try:
        print(json.dumps(asyncio.run(collect(Settings.from_env(), plan=args.plan, apply=args.apply))))
    except Refused as exc:
        sys.exit(f"已拒绝：{exc}")
    except (OSError, ValueError, TypeError, KeyError, AttributeError, BotoCoreError, ClientError, SQLAlchemyError) as exc:
        sys.exit(f"图片回收中止，请检查清单、配置和存储状态（{type(exc).__name__}）")
