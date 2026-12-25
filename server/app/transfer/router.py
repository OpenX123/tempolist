"""账号导入与跨站授权。流程见 service.py。"""
import hashlib
from base64 import urlsafe_b64encode
from hmac import compare_digest
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Depends, Path, Request
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import select, update

from ..core.security import bearer, current, fail
from ..core.site import get_site
from ..core.util import digest, new_secret, now_iso
from ..models import TransferGrant, User, Workspace
from ..sync.schema import EntityType, Id
from ..sync.service import to_dict
from . import merge, service

router = APIRouter(prefix="/api/v2", tags=["transfer"])

CODE_MINUTES = 5
TOKEN_MINUTES = 60


class Importer(BaseModel):
    workspace_id: str
    job_id: str | None  # 跨站凭据只对应一次导入。登录会话为空，可访问自己的全部导入


async def importer(request: Request) -> Importer:
    token, db = bearer(request), request.app.state.db
    if token.startswith("tt_"):
        async with db.read() as s:
            row = (await s.execute(
                select(TransferGrant.id, User.role, Workspace.id).join(User, User.id == TransferGrant.user_id)
                .join(Workspace, Workspace.user_id == User.id)
                .where(TransferGrant.token_hash == digest(token), TransferGrant.expires_at > now_iso()))).first()
        if not row:
            fail(401, "unauthenticated", "迁移授权已过期，请重新授权")
        if row[1] == "disabled":
            fail(403, "disabled", "账号已停用")
        return Importer(workspace_id=row[2], job_id=row[0])
    return Importer(workspace_id=(await current(request)).workspace.id, job_id=None)


def own_job(id: Id, me: Importer = Depends(importer)) -> tuple[str, str]:
    if me.job_id and me.job_id != id:
        fail(404, "not_found", "没有这次导入")
    return id, me.workspace_id


class Manifest(BaseModel):
    format_version: int
    timezone: str = Field(max_length=64)
    counts: dict[EntityType, int]


class NewImport(BaseModel):
    id: Id  # 由来源端生成，回执丢失后可以重发
    source_id: Id
    manifest: Manifest


class Item(BaseModel):
    entity: EntityType
    id: Id
    data: dict | None


class Chunk(BaseModel):
    items: list[Item] = Field(max_length=1000)


class Choice(BaseModel):
    entity: EntityType
    id: Id
    take: Literal["target", "incoming"]
    version: int  # 选择时看到的目标版本


class Commit(BaseModel):
    digest: str
    choices: list[Choice] = []


async def _account(s, request: Request, user: User, workspace: Workspace) -> dict:
    site = await get_site(s)
    return {"site_name": site["site_name"], "instance_id": site["instance_id"], "public_url": request.app.state.settings.public_url,
            "workspace_id": workspace.id, "account": {"id": user.id, "email": user.email, "name": user.name, "role": user.role}}


@router.get("/imports/target")
async def target(request: Request, me=Depends(current)):
    """上传前的预览所需：目标账号、现有数量，以及判断重名用的清单和标签。"""
    async with request.app.state.db.read() as s:
        rows = {k: to_dict(r) for k, r in (await service._target(s, me.workspace.id)).items()}
        seen = await service._seen(s, me.workspace.id)
        out = await _account(s, request, me.user, me.workspace)
    organize = [(k, d) for k, d in rows.items() if k[0] in ("list", "tag")]
    return out | {"tasks": merge.task_states(rows), "organize": [{"entity": e, "id": id, "data": d} for (e, id), d in organize],
                  "seen": {f"{e}:{id}": r.digest for (e, id), r in seen.items() if e in ("list", "tag")}}


@router.post("/imports")
async def create(body: NewImport, request: Request, me: Importer = Depends(importer)):
    job = await service.create_job(request.app.state.db, job_id=me.job_id or body.id, workspace_id=me.workspace_id,
                                   source_id=body.source_id, manifest=body.manifest.model_dump())
    return {"id": job.id, "status": job.status}


@router.get("/imports/{id}")
async def status(request: Request, job=Depends(own_job)):
    return await service.status(request.app.state.db, *job)


@router.put("/imports/{id}/chunks/{n}")
async def put_chunk(body: Chunk, request: Request, n: Annotated[int, Path(ge=0, le=100_000)], job=Depends(own_job)):
    await service.put_chunk(request.app.state.db, *job, n, body.items)
    return {"n": n, "items": len(body.items)}


@router.get("/imports/{id}/preview")
async def preview(request: Request, job=Depends(own_job)):
    return await service.preview(request.app.state.db, *job)


@router.post("/imports/{id}/commit")
async def commit(body: Commit, request: Request, job=Depends(own_job)):
    state = request.app.state
    return await service.commit(state.db, state.hub, *job, body.digest, {(c.entity, c.id): (c.take, c.version) for c in body.choices})


@router.delete("/imports/{id}", status_code=204)
async def cancel(request: Request, job=Depends(own_job)):
    await service.cancel(request.app.state.db, *job)


# —— 跨站授权 —— 目标站本人确认后签发一次性授权码，来源站凭 PKCE 换取只能完成一次导入的短期凭据。


class NewGrant(BaseModel):
    source: Annotated[str, StringConstraints(max_length=300)]
    challenge: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{43}$")]


def _is_origin(value: str) -> bool:
    try:
        u = urlsplit(value)
        u.port  # 端口无效时抛 ValueError
    except ValueError:
        return False
    return u.scheme in ("http", "https") and bool(u.hostname) and "@" not in u.netloc and value == f"{u.scheme}://{u.netloc}"


@router.post("/transfer/grants")
async def grant(body: NewGrant, request: Request, me=Depends(current)):
    if not _is_origin(body.source):
        fail(422, "bad_source", "来源站点地址无效")
    code = new_secret("tc_")
    async with request.app.state.db.write() as s:
        s.add(TransferGrant(id=str(uuid4()), user_id=me.user.id, source_origin=body.source, challenge=body.challenge,
                            code_hash=digest(code), created_at=now_iso(), expires_at=now_iso(minutes=CODE_MINUTES)))
    return {"code": code}


class Redeem(BaseModel):
    code: str = Field(max_length=100)
    verifier: Annotated[str, StringConstraints(min_length=43, max_length=128)]


@router.post("/transfer/token")
async def redeem(body: Redeem, request: Request):
    token = new_secret("tt_")
    async with request.app.state.db.write() as s:
        row = (await s.execute(select(TransferGrant).where(TransferGrant.code_hash == digest(body.code)).with_for_update())).scalar_one_or_none()
        if not row or row.used_at or row.expires_at <= now_iso():
            fail(400, "invalid_code", "授权已过期或已使用，请重新授权")
        # 浏览器跨域请求必带 Origin 且页面无法伪造，据此确认换取凭据的就是用户同意的那个来源站。
        if request.headers.get("origin") != row.source_origin:
            fail(403, "source_mismatch", "来源站点与授权时不一致")
        challenge = urlsafe_b64encode(hashlib.sha256(body.verifier.encode()).digest()).rstrip(b"=").decode()
        if not compare_digest(challenge, row.challenge):
            fail(400, "invalid_code", "授权校验失败，请重新授权")
        user = await s.get(User, row.user_id)
        if user.role == "disabled":
            fail(403, "disabled", "账号已停用")
        workspace = (await s.execute(select(Workspace).where(Workspace.user_id == user.id))).scalar_one()
        expires = now_iso(minutes=TOKEN_MINUTES)
        await s.execute(update(TransferGrant).where(TransferGrant.id == row.id)
                        .values(used_at=now_iso(), token_hash=digest(token), expires_at=expires))
        return {"token": token, "expires_at": expires, "job_id": row.id} | await _account(s, request, user, workspace)
