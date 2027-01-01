"""python -m app.ops 命令行。用法与停写步骤见 deploy/README.md。"""
import argparse
import asyncio
import json
import sys
from dataclasses import replace
from pathlib import Path

from ..core.config import Settings, _db_url
from . import service

parser = argparse.ArgumentParser(prog="python -m app.ops")
sub = parser.add_subparsers(dest="command", required=True)
for name, text in (("backup", "仅备份数据库"), ("restore", "仅恢复数据库到空库"),
                   ("backup-full", "完整备份数据库与所有工作区原图"), ("restore-full", "恢复到空库及空图片存储")):
    p = sub.add_parser(name, help=text)
    p.add_argument("file", type=Path)
    p.add_argument("--db", default=None, help="数据库地址，默认取 DATABASE_URL")
    if name == "restore-full":
        target = p.add_mutually_exclusive_group(required=True)
        target.add_argument("--image-dir", type=Path, help="空的图片目录或新目录")
        target.add_argument("--image-s3-bucket", help="专用空桶")
for name, text in (("copy", "把整库复制到空库，须先停止服务"), ("verify", "逐表核对两个库")):
    p = sub.add_parser(name, help=text)
    p.add_argument("--from", dest="source", required=True)
    p.add_argument("--to", dest="target", required=True)


p = sub.add_parser("retention", help="预览或分批清理失效记录和日志", allow_abbrev=False)
mode = p.add_mutually_exclusive_group()
mode.add_argument("--plan", type=Path, help="写入新预览清单，不删除")
mode.add_argument("--apply", type=Path, help="复核预览清单后执行本批删除")
p.add_argument("--audit-archive", type=Path, dest="archive", help="删除审计前写入的新文件")
for option, help_text in (("invalid-days", "失效记录保留天数，默认 30"), ("mcp-days", "AI 调用日志保留天数，默认 90"),
                          ("event-days", "站内提醒保留天数，默认 90"), ("audit-days", "审计保留天数，默认 365"),
                          ("batch", "每表最多处理条数，默认 500，上限 500")):
    p.add_argument("--" + option, type=int, default=argparse.SUPPRESS, help=help_text)


async def main(args) -> int:
    if args.command == "retention":
        from sqlalchemy.exc import SQLAlchemyError
        from . import retention
        try:
            result = await retention.run(Settings.from_env().database_url,
                                         **{k: v for k, v in vars(args).items() if k != "command"})
        except (OSError, ValueError, TypeError, KeyError, OverflowError, SQLAlchemyError) as exc:
            raise service.Refused(f"清理中止，请检查数据库、清单、配置和归档路径（{type(exc).__name__}）") from None
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if args.command in ("backup-full", "restore-full"):
        from . import archive
        settings = Settings.from_env()
        if args.db:
            settings = replace(settings, database_url=_db_url(args.db))
        if args.command == "backup-full":
            await archive.backup_full(settings, args.file)
        else:
            if not args.image_dir and not (args.image_s3_bucket or "").strip():
                raise service.Refused("请指定空图片目录或空桶")
            settings = replace(settings, image_dir=args.image_dir or settings.image_dir,
                               image_s3_bucket=(args.image_s3_bucket or "").strip())
            await archive.restore_full(args.file, settings)
        print("完成")
        return 0
    if args.command in ("backup", "restore"):
        url = _db_url(args.db) if args.db else Settings.from_env().database_url
        await (service.backup(url, args.file) if args.command == "backup" else service.restore(args.file, url))
        print("完成")
        return 0
    source, target = _db_url(args.source), _db_url(args.target)
    if args.command == "copy":
        await service.copy(source, target)
    report = await service.verify(source, target)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


try:
    sys.exit(asyncio.run(main(parser.parse_args())))
except service.Refused as e:
    sys.exit(f"已拒绝：{e}")
