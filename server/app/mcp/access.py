"""AI 权限与凭据。站点、角色、个人、凭据四层同时允许才可调用，列工具和调用都从库里重新计算。"""
from dataclasses import dataclass

from sqlalchemy import select

from ..core.security import fail
from ..core.site import TOOLS_READ, TOOLS_WRITE, get_site
from ..core.util import digest, now_iso
from ..models import Credential, OAuthToken, User, Workspace

ALL = TOOLS_READ + TOOLS_WRITE
MODES = {"off": [], "read": TOOLS_READ, "write": ALL}
CEILING = {"admin": "write", "standard": "write", "readonly": "read", "web": "off", "disabled": "off"}


def blocked_by(site: dict, user: User, tools, name: str) -> str | None:
    """返回最先拒绝该工具的一层，全部允许时为 None。"""
    layers = {
        "site": site["allowed_tools"] if site["mcp_enabled"] else [],
        "role": MODES[CEILING[user.role]],
        "personal": MODES[user.mcp_mode],
        "credential": tools,
    }
    return next((layer for layer, allowed in layers.items() if name not in allowed), None)


def effective(site: dict, user: User, tools=ALL) -> list[str]:
    return [t for t in ALL if not blocked_by(site, user, tools, t)]


def choose(site: dict, user: User, tools: list[str]) -> list[str]:
    """核对用户勾选的工具都在当前允许范围内。"""
    allowed = effective(site, user)
    if not tools or not set(tools) <= set(allowed):
        fail(403, "tools_out_of_range", "所选工具超出当前允许范围，请刷新后重新选择")
    return [t for t in allowed if t in tools]


@dataclass(frozen=True)
class Caller:
    user: User
    workspace: Workspace
    credential: Credential
    site: dict
    problem: str | None  # expired | revoked


async def resolve(db, token: str) -> Caller | None:
    """过期和已吊销的凭据仍能认出归属，用于记录拒绝原因。刷新凭据不能用于访问。"""
    mark = digest(token)
    async with db.read() as s:
        access = await s.get(OAuthToken, mark)
        if access and access.kind != "access":
            return None
        row = (await s.execute(
            select(User, Workspace, Credential)
            .join(Workspace, Workspace.user_id == User.id).join(Credential, Credential.user_id == User.id)
            .where(Credential.id == access.credential_id if access else Credential.token_hash == mark)
        )).first()
        if not row:
            return None
        site = await get_site(s)
    credential, now = row[2], now_iso()
    ends = [e for e in (credential.expires_at, access and access.expires_at) if e]
    problem = "revoked" if credential.revoked_at else "expired" if any(e <= now for e in ends) else None
    return Caller(*row, site, problem)
