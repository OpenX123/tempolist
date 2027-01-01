"""管理员独立验证。验证器密钥只在服务器私有目录中保存，不随业务数据库导出。"""
import argparse
import asyncio
import os
import re
import stat
from pathlib import Path
from uuid import UUID, uuid4

import pyotp
from fastapi import BackgroundTasks
from sqlalchemy import select, update

from ..auth.notifications import Notices
from ..core.config import Settings
from ..core.db import Database
from ..core.security import fail
from ..core.util import now_iso
from ..models import Session, User


def _check_directory(directory: Path):
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or (os.name != "nt" and info.st_mode & 0o077):
        raise ValueError("验证器目录须是私有目录，仅限服务账号访问")


async def provision(db: Database, settings: Settings, email: str, rotate: bool = False) -> Path:
    """仅供服务器本地操作。新文件落盘后才切换绑定，避免写失败导致旧验证器失效。"""
    directory = settings.admin_mfa_dir
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    _check_directory(directory)
    later = BackgroundTasks()
    async with db.write() as s:
        user = await s.scalar(select(User).where(User.email == email.strip().lower()).with_for_update())
        if not user or user.role != "admin":
            raise ValueError("请指定已有管理员的登录邮箱")
        if user.admin_factor_id and not rotate:
            raise ValueError("已配置验证器。仅丢失或需要更换时使用 --rotate")
        factor = str(uuid4())
        path = directory / factor
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
            f.write(pyotp.random_base32() + "\n")
            f.flush()
            os.fsync(f.fileno())
        kind = "mfa_rotated" if user.admin_factor_id else "mfa_bound"
        user.admin_factor_id, user.admin_otp_counter = factor, None
        await s.execute(update(Session).where(Session.user_id == user.id, Session.admin_verified_at.is_not(None),
                                               Session.revoked_at.is_(None)).values(revoked_at=now_iso()))
        await Notices(settings, later).admin_change(s, [user], kind)
    # 命令行没有响应后的回调，提交后再发可选邮件。
    await later()
    return path


def verify(settings: Settings, user: User, otp: str):
    """调用方持有用户写锁，成功签发和记录已用时间步在同一个事务内。"""
    if not user.admin_factor_id:
        fail(403, "admin_setup", "请先在服务器上为此管理员配置验证器")
    try:
        _check_directory(settings.admin_mfa_dir)
        path = settings.admin_mfa_dir / str(UUID(user.admin_factor_id))
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or (os.name != "nt" and info.st_mode & 0o077):
            raise ValueError
        secret = path.read_text(encoding="ascii").strip()
        if not re.fullmatch("[A-Z2-7]{32}", secret):
            raise ValueError
        code = pyotp.TOTP(secret)
        counter = code.verify_and_get_timecode(otp, valid_window=1)
    except pyotp.OTPVerificationError:
        fail(403, "admin_otp", "动态码无效，请使用验证器中的最新动态码")
    except (OSError, ValueError):
        fail(503, "admin_factor", "验证器配置不可用，请联系服务器管理员")
    if user.admin_otp_counter is not None and counter <= user.admin_otp_counter:
        fail(403, "admin_otp", "此动态码已使用，请等待下一个动态码")
    user.admin_otp_counter = counter


async def main():
    parser = argparse.ArgumentParser(description="绑定管理员验证器，密钥只写入服务器私有文件")
    parser.add_argument("email")
    parser.add_argument("--rotate", action="store_true", help="更换验证器，同时注销该账号现有后台会话")
    args = parser.parse_args()
    settings = Settings.from_env()
    db = Database(settings.database_url)
    try:
        path = await provision(db, settings, args.email, args.rotate)
        print(f"请通过安全渠道将私有文件中的设置密钥导入验证器（TOTP，6 位，30 秒）。请勿删除该文件。文件位置 {path}")
    except (ValueError, OSError) as e:
        raise SystemExit(str(e)) from None
    finally:
        await db.dispose()


if __name__ == "__main__":
    asyncio.run(main())
