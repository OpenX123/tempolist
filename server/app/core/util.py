import hashlib
import json
import secrets
from datetime import UTC, datetime, timedelta


def iso(moment: datetime) -> str:
    """毫秒精度 UTC，与 JS Date.toISOString() 同格式，可直接按字符串比较先后。"""
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def now_iso(**delta) -> str:
    return iso(datetime.now(UTC) + timedelta(**delta))


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def new_secret(prefix: str = "") -> str:
    return prefix + secrets.token_urlsafe(32)


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
