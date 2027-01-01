import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import HttpUrl

ROOT = Path(__file__).resolve().parents[3]


def secure_origin(value: str) -> str:
    """只接受站点根地址，明文仅供本机开发。解析前检查原始主机，避免短格式 IP 被自动展开。"""
    if not re.fullmatch(r"https?://[^/?#@\\\s\x00-\x1f\x7f]+/?", value, re.I):
        raise ValueError("请输入完整的站点根地址")
    url = HttpUrl(value)
    if url.scheme != "https" and urlsplit(value).hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("站点必须使用 HTTPS")
    return str(url).rstrip("/")


def _db_url(raw: str) -> str:
    if raw.startswith("postgresql://"):
        raw = raw.replace("postgresql://", "postgresql+psycopg://", 1)
    if not raw.startswith(("sqlite+aiosqlite://", "postgresql+psycopg://")):
        raise RuntimeError("DATABASE_URL 仅支持 sqlite+aiosqlite 或 postgresql+psycopg")
    return raw


@dataclass(frozen=True)
class Settings:
    database_url: str = "sqlite+aiosqlite:///./tempolist.db"
    # 部署时核准的外部地址。OAuth 发现、MCP 地址和授权资源都以它为准，不信任请求头。
    public_url: str = "http://127.0.0.1:8000"
    web_dist: Path = field(default=ROOT / "apps/web/dist")
    admin_dist: Path = field(default=ROOT / "apps/admin/dist")
    admin_mfa_dir: Path = field(default_factory=lambda: (Path("/data") if os.access("/data", os.W_OK)
                                                       else Path.home() / ".local/share/tempolist") / "admin-mfa")
    # 官方容器挂载 /data，开发环境默认放到仓库外，避免误提交用户图片。
    image_dir: Path = field(default_factory=lambda: (Path("/data") if os.access("/data", os.W_OK)
                                                   else Path.home() / ".local/share/tempolist") / "images")
    image_s3_bucket: str = ""
    image_quota_bytes: int = 1_000_000_000
    image_retention_days: int = 30
    smtp_url: str = ""  # smtp://user:pass@host:587 或 smtps://…
    smtp_from: str = ""
    security_email_enabled: bool = False
    change_retention_days: int = 90
    gateway_limits: str = ""
    setup_code: str = ""  # 部署脚本每次启动生成，让多个进程打印同一个初始化码

    def __post_init__(self):
        if self.image_quota_bytes < 1 or self.image_retention_days < 1:
            raise ValueError("IMAGE_QUOTA_BYTES 和 IMAGE_RETENTION_DAYS 必须为正整数")

    @staticmethod
    def from_env() -> "Settings":
        e = os.environ
        d = Settings()
        return Settings(
            database_url=_db_url(e.get("DATABASE_URL", d.database_url)),
            public_url=secure_origin(e.get("PUBLIC_URL", d.public_url)),
            web_dist=Path(e.get("WEB_DIST", d.web_dist)),
            admin_dist=Path(e.get("ADMIN_DIST", d.admin_dist)),
            admin_mfa_dir=Path(e.get("ADMIN_MFA_DIR", d.admin_mfa_dir)),
            image_dir=Path(e.get("IMAGE_DIR", d.image_dir)),
            image_s3_bucket=e.get("IMAGE_S3_BUCKET", "").strip(),
            image_quota_bytes=int(e.get("IMAGE_QUOTA_BYTES", d.image_quota_bytes)),
            image_retention_days=int(e.get("IMAGE_RETENTION_DAYS", d.image_retention_days)),
            smtp_url=e.get("SMTP_URL", ""),
            smtp_from=e.get("SMTP_FROM", ""),
            security_email_enabled=e.get("SECURITY_EMAIL_ENABLED", "").strip().lower() in ("1", "true", "yes"),
            setup_code=e.get("SETUP_CODE", ""),
            gateway_limits=e.get("GATEWAY_LIMITS", ""),
            change_retention_days=int(e.get("CHANGE_RETENTION_DAYS", d.change_retention_days)),
        )
