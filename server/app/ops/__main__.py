"""python -m app.ops backup|restore|copy|verify。用法与停写步骤见 deploy/README.md。"""
import argparse
import asyncio
import json
import sys
from pathlib import Path

from ..core.config import Settings, _db_url
from . import service

parser = argparse.ArgumentParser(prog="python -m app.ops")
sub = parser.add_subparsers(dest="command", required=True)
for name, text in (("backup", "备份到新文件，服务可以继续运行"), ("restore", "从备份文件恢复到空库")):
    p = sub.add_parser(name, help=text)
    p.add_argument("file", type=Path)
    p.add_argument("--db", default=None, help="数据库地址，默认取 DATABASE_URL")
for name, text in (("copy", "把整库复制到空库，须先停止服务"), ("verify", "逐表核对两个库")):
    p = sub.add_parser(name, help=text)
    p.add_argument("--from", dest="source", required=True)
    p.add_argument("--to", dest="target", required=True)


async def main(args) -> int:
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
