import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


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
    smtp_url: str = ""  # smtp://user:pass@host:587 或 smtps://…
    smtp_from: str = ""
    change_retention_days: int = 90
    setup_code: str = ""  # 部署脚本每次启动生成，让多个进程打印同一个初始化码

    @staticmethod
    def from_env() -> "Settings":
        e = os.environ
        d = Settings()
        return Settings(
            database_url=_db_url(e.get("DATABASE_URL", d.database_url)),
            public_url=e.get("PUBLIC_URL", d.public_url).rstrip("/"),
            web_dist=Path(e.get("WEB_DIST", d.web_dist)),
            admin_dist=Path(e.get("ADMIN_DIST", d.admin_dist)),
            smtp_url=e.get("SMTP_URL", ""),
            smtp_from=e.get("SMTP_FROM", ""),
            setup_code=e.get("SETUP_CODE", ""),
            change_retention_days=int(e.get("CHANGE_RETENTION_DAYS", d.change_retention_days)),
        )
