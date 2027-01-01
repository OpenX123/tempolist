"""OAuth 2.1 授权服务器：公开客户端、授权码 + PKCE S256、刷新轮换。

客户端不持有密钥，身份由 PKCE 和精确回调地址保证。所有地址以 settings.public_url 为准。
"""
import base64
import hashlib
import hmac
import re
from typing import Annotated, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit
from uuid import NAMESPACE_URL, uuid4, uuid5

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import delete, update

from ..auth.notifications import Alerts, Notices
from ..core import rate
from ..core.security import Identity, current, fail, lock_identity
from ..core.site import get_site
from ..core.util import digest, new_secret, now_iso
from ..models import Credential, OAuthClient, OAuthCode, OAuthToken, User
from .access import choose, effective
from .tools import TOOLS

router = APIRouter()

LOOPBACK = ("127.0.0.1", "localhost", "::1")
CODE_MINUTES = 5
REFRESH_DAYS = 30  # 每次刷新顺延，连续 30 天不用则需重新授权


def resource_url(settings) -> str:
    return settings.public_url + "/mcp"


def tool_options(tools: list[str]) -> list[dict]:
    """供界面勾选的工具清单。"""
    return [{"name": t, "title": TOOLS[t].title, "write": not TOOLS[t].spec()["annotations"]["readOnlyHint"]} for t in tools]


# —— 发现 ——


@router.get("/.well-known/oauth-protected-resource")
@router.get("/.well-known/oauth-protected-resource/mcp")
async def resource_metadata(request: Request):
    s = request.app.state.settings
    return {"resource": resource_url(s), "authorization_servers": [s.public_url], "bearer_methods_supported": ["header"],
            "resource_name": "时序清单"}


@router.get("/.well-known/oauth-authorization-server")
async def server_metadata(request: Request):
    base = request.app.state.settings.public_url
    return {
        "issuer": base,
        "authorization_endpoint": base + "/oauth/authorize",
        "token_endpoint": base + "/oauth/token",
        "registration_endpoint": base + "/oauth/register",
        "revocation_endpoint": base + "/oauth/revoke",
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "authorization_response_iss_parameter_supported": True,
    }


# —— 客户端注册 ——


def _valid_redirect(uri) -> bool:
    """只允许 https 或本机回环。浏览器会把反斜杠当成斜杠，因此连同空白和控制字符一并拒绝。"""
    if not isinstance(uri, str) or len(uri) > 500 or not re.fullmatch(r"[!-\[\]-~]+", uri):
        return False
    try:
        u = urlsplit(uri)
        _ = u.port
    except ValueError:
        return False
    if u.fragment or "#" in uri or u.username is not None or not u.hostname:
        return False
    return u.scheme == "https" or (u.scheme == "http" and u.hostname in LOOPBACK)


def _same_redirect(registered: str, asked: str) -> bool:
    """精确匹配。回环地址的端口由客户端临时占用，按 RFC 8252 忽略端口。"""
    if registered == asked:
        return True
    a, b = urlsplit(registered), urlsplit(asked)
    return a.hostname in LOOPBACK and (a.scheme, a.hostname, a.path, a.query) == (b.scheme, b.hostname, b.path, b.query)


class Registration(BaseModel):
    client_name: str = Field(default="未命名客户端", min_length=1, max_length=120)
    redirect_uris: list = Field(min_length=1, max_length=10)


def _refused(error: str, message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": error, "error_description": message}, status, {"Cache-Control": "no-store"})


@router.post("/oauth/register")
async def register(request: Request):
    # shortcut: 未使用的注册记录不清理，只限制来源频率。记录多到影响存储时再加定期清理。
    if wait := await rate.hit(request.app.state.db, "oauth_register", {rate.key("oauth_register", rate.source(request)): 30}):
        return JSONResponse({"error": "temporarily_unavailable"}, 429, {"Retry-After": str(wait)})
    try:
        body = Registration.model_validate_json(await request.body())
    except ValidationError:
        return _refused("invalid_client_metadata", "注册信息无效")
    if not all(map(_valid_redirect, body.redirect_uris)):
        return _refused("invalid_redirect_uri", "回调地址只允许 https 或本机回环地址")
    client = OAuthClient(id=str(uuid4()), name=body.client_name, redirect_uris=body.redirect_uris, created_at=now_iso())
    async with request.app.state.db.write() as s:
        s.add(client)
    return JSONResponse({"client_id": client.id, "client_name": client.name, "redirect_uris": client.redirect_uris,
                         "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"],
                         "token_endpoint_auth_method": "none"}, 201, {"Cache-Control": "no-store"})


# —— 本人确认。由用户端 /oauth/authorize 页面带登录会话调用 ——


class AuthRequest(BaseModel):
    response_type: Literal["code"]
    client_id: str = Field(max_length=64)
    redirect_uri: str = Field(max_length=500)
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    code_challenge_method: Literal["S256"]
    resource: str | None = Field(default=None, max_length=300)
    state: str | None = Field(default=None, max_length=2000)


class Approval(AuthRequest):
    tools: list[str] = []
    allow: bool


async def _client(s, request: Request, q: AuthRequest) -> OAuthClient:
    """参数有误时在本页提示，不跳转到未经核对的地址。"""
    client = await s.get(OAuthClient, q.client_id)
    if not client:
        fail(400, "client_unknown", "这个客户端没有登记，请在客户端中重新发起授权")
    if not _valid_redirect(q.redirect_uri) or not any(_same_redirect(u, q.redirect_uri) for u in client.redirect_uris):
        fail(400, "redirect_mismatch", "回调地址与登记的不一致，已停止授权")
    if q.resource and q.resource.rstrip("/") != resource_url(request.app.state.settings):
        fail(400, "resource_mismatch", "请求访问的不是本站的 AI 服务")
    return client


@router.get("/api/v2/oauth/request")
async def consent_request(q: Annotated[AuthRequest, Query()], request: Request, me: Identity = Depends(current)):
    async with request.app.state.db.read() as s:
        client = await _client(s, request, q)
        site = await get_site(s)
    return {"client_name": client.name, "redirect_uri": q.redirect_uri, "redirect_host": urlsplit(q.redirect_uri).hostname,
            "account": me.user.email, "resource": resource_url(request.app.state.settings), "mcp_mode": me.user.mcp_mode,
            "tools": tool_options(effective(site, me.user))}


@router.post("/api/v2/oauth/approve")
async def approve(q: Approval, request: Request, me: Identity = Depends(current)):
    settings = request.app.state.settings
    async with request.app.state.db.write() as s:
        await _client(s, request, q)
        if q.allow:
            code = new_secret("sxc_")
            user = await lock_identity(s, me)
            tools = choose(await get_site(s), user, q.tools)
            s.add(OAuthCode(code_hash=digest(code), client_id=q.client_id, user_id=me.user.id, redirect_uri=q.redirect_uri,
                            challenge=q.code_challenge, resource=resource_url(settings), tools=tools,
                            expires_at=now_iso(minutes=CODE_MINUTES)))
            answer = {"code": code}
        else:
            answer = {"error": "access_denied"}
    answer |= {"iss": settings.public_url} | ({"state": q.state} if q.state is not None else {})
    return {"redirect": q.redirect_uri + ("&" if "?" in q.redirect_uri else "?") + urlencode(answer)}


# —— 换取、刷新与吊销 ——


class Invalid(Exception):
    """error 为 RFC 6749 错误代码。抛出时事务照常提交，核销和吊销不能随失败回滚。"""


async def _form(request: Request) -> dict:
    return dict(parse_qsl((await request.body()).decode("utf-8", "replace"), keep_blank_values=True))


async def _spend(s, model, mark: str) -> bool:
    """原子核销授权码或刷新凭据，并发时只有一个成功。"""
    key = model.code_hash if model is OAuthCode else model.token_hash
    done = await s.execute(update(model).where(key == mark, model.used_at.is_(None)).values(used_at=now_iso())
                           .execution_options(synchronize_session=False))
    return done.rowcount == 1


async def _revoke(s, credential_id: str):
    await s.execute(update(Credential).where(Credential.id == credential_id, Credential.revoked_at.is_(None)).values(revoked_at=now_iso()))


async def _issue(s, credential: Credential) -> dict:
    """签发一对新凭据，同时清掉这条授权已到期的旧记录。"""
    ttl, access, refresh = (await get_site(s))["access_token_ttl"], new_secret("sxa_"), new_secret("sxr_")
    credential.expires_at = now_iso(days=REFRESH_DAYS)
    await s.execute(delete(OAuthToken).where(OAuthToken.credential_id == credential.id, OAuthToken.expires_at < now_iso()))
    s.add(OAuthToken(token_hash=digest(access), credential_id=credential.id, kind="access", expires_at=now_iso(seconds=ttl)))
    s.add(OAuthToken(token_hash=digest(refresh), credential_id=credential.id, kind="refresh", expires_at=credential.expires_at))
    return {"access_token": access, "token_type": "Bearer", "expires_in": ttl, "refresh_token": refresh}


async def _exchange(s, form: dict, notices: Notices) -> dict:
    mark = digest(form.get("code", ""))
    code = await s.get(OAuthCode, mark)
    if not code:
        raise Invalid("invalid_grant")
    credential_id = str(uuid5(NAMESPACE_URL, mark))  # 由授权码推出，重放时能找到并吊销已签发的授权
    user = await s.get(User, code.user_id, with_for_update=True)
    if not await _spend(s, OAuthCode, mark):
        await _revoke(s, credential_id)
        raise Invalid("invalid_grant")
    proof = base64.urlsafe_b64encode(hashlib.sha256(form.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode()
    if (code.expires_at <= now_iso() or form.get("client_id") != code.client_id or form.get("redirect_uri") != code.redirect_uri
            or not hmac.compare_digest(proof, code.challenge) or user.role == "disabled"):
        raise Invalid("invalid_grant")
    if form.get("resource", code.resource).rstrip("/") != code.resource:
        raise Invalid("invalid_target")
    client = await s.get(OAuthClient, code.client_id)
    credential = Credential(id=credential_id, user_id=user.id, kind="oauth", client_id=client.id, name=client.name, tools=code.tools,
                            created_at=now_iso())
    s.add(credential)
    notices.add(s, user, "ai_granted", "AI 客户端已通过 OAuth 取得授权。如非本人操作，请立即撤销。")
    await s.flush()
    return await _issue(s, credential)


async def _refresh(s, form: dict, notices: Notices) -> dict:
    mark = digest(form.get("refresh_token", ""))
    token = await s.get(OAuthToken, mark)
    credential = await s.get(Credential, token.credential_id) if token and token.kind == "refresh" else None
    if not credential or credential.client_id != form.get("client_id"):
        raise Invalid("invalid_grant")
    user = await s.get(User, credential.user_id)
    if credential.revoked_at or token.expires_at <= now_iso() or user.role == "disabled":
        raise Invalid("invalid_grant")
    if form.get("resource", resource_url(notices.settings)).rstrip("/") != resource_url(notices.settings):
        raise Invalid("invalid_target")
    if not await _spend(s, OAuthToken, mark):  # 已轮换过的凭据再次出现，可能已泄露，整条授权作废
        await _revoke(s, credential.id)
        raise Invalid("invalid_grant")
    return await _issue(s, credential)


@router.post("/oauth/token")
async def token(request: Request, notices: Alerts):
    form = await _form(request)
    grant = {"authorization_code": _exchange, "refresh_token": _refresh}.get(form.get("grant_type"))
    if not grant:
        return _refused("unsupported_grant_type", "只支持授权码和刷新凭据")
    problem = None
    async with request.app.state.db.write() as s:
        try:
            body = await grant(s, form, notices)
        except Invalid as e:
            problem = str(e)
    if problem:
        return _refused(problem, "授权无效或已失效，请重新授权")
    return JSONResponse(body, headers={"Cache-Control": "no-store", "Pragma": "no-cache"})


@router.post("/oauth/revoke")
async def revoke(request: Request):
    """任一凭据被吊销时整条授权失效。未知凭据按 RFC 7009 同样返回 200。"""
    form = await _form(request)
    async with request.app.state.db.write() as s:
        found = await s.get(OAuthToken, digest(form.get("token", "")))
        credential = await s.get(Credential, found.credential_id) if found else None
        if credential and form.get("client_id", credential.client_id) == credential.client_id:
            await _revoke(s, credential.id)
    return JSONResponse({}, headers={"Cache-Control": "no-store"})
