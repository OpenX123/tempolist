import asyncio
import json
from contextlib import asynccontextmanager

from anyio import CancelScope
from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from ..core.security import Identity, bearer, current, fail, resolve_session
from ..core.site import get_site
from ..core.util import now_iso
from ..models import ChangeLog, DeviceCursor, Workspace
from . import listener
from .retention import daily
from .schema import ENTITIES, Operation
from .service import submit, to_dict

router = APIRouter(prefix="/api/v2", tags=["sync"])

PROTOCOL, MIN_PROTOCOL = 1, 1
PAGE = 500
KEEPALIVE = 20


@asynccontextmanager
async def lifespan(app):
    cleaning = asyncio.create_task(daily(app.state.db, app.state.settings.change_retention_days))
    async with listener.lifespan(app):
        yield
    cleaning.cancel()
    await asyncio.gather(cleaning, return_exceptions=True)


@router.get("/capabilities")
async def capabilities(request: Request):
    """无需登录。客户端据此识别实例、协商协议并决定显示初始化还是登录。"""
    async with request.app.state.db.read() as s:
        site = await get_site(s)
    return {
        "instance_id": site["instance_id"],
        "site_name": site["site_name"],
        "login_origin": site["login_origin"],
        "setup_done": site["setup_done"],
        "registration": site["registration"],
        "image_storage": "s3" if request.app.state.settings.image_s3_bucket else "local",
        "mail_enabled": bool(request.app.state.settings.smtp_url),
        "public_url": request.app.state.settings.public_url,
        "protocol": PROTOCOL,
        "min_protocol": MIN_PROTOCOL,
        "push": False,
    }


async def _workspace(s, identity: Identity) -> Workspace:
    return (await s.execute(select(Workspace).where(Workspace.id == identity.workspace.id))).scalar_one()


@router.get("/snapshot")
async def snapshot(request: Request, version: int | None = Query(None, ge=0), page: str = "", me=Depends(current)):
    """各页绑定首页返回的 version，只给在该序号之后未再改动的行。其余由 changes?after=version 补齐。"""
    async with request.app.state.db.read() as s:
        ws = await _workspace(s, me)
        version = ws.seq if version is None else version
        if version > ws.seq or version < ws.min_seq:
            fail(410, "cursor_expired", "快照已过期，请重新开始")
        kinds = list(ENTITIES)
        kind, _, last = page.partition(":")
        at = kinds.index(kind) if kind in kinds else 0
        items, following = [], None
        while at < len(kinds):
            model = ENTITIES[kinds[at]][0]
            rows = (await s.execute(
                select(model).where(model.workspace_id == ws.id, model.seq <= version, model.id > last)
                .order_by(model.id).limit(PAGE - len(items))
            )).scalars().all()
            items += [{"entity": kinds[at], "id": r.id, "data": to_dict(r)} for r in rows]
            if len(items) >= PAGE:
                following = f"{kinds[at]}:{rows[-1].id}"
                break
            at, last = at + 1, ""
    return {"version": version, "items": items, "next": following}


@router.get("/changes")
async def changes(request: Request, after: int = Query(ge=0), limit: int = Query(200, ge=1, le=1000), me=Depends(current)):
    """按提交序号返回完整批次。limit 计批次数，任何批次都不会被截断。"""
    async with request.app.state.db.read() as s:
        ws = await _workspace(s, me)
        if after > ws.seq or after < ws.min_seq:
            fail(410, "cursor_expired", "增量已过期，请重建快照")
        # shortcut: 单页批次数固定，不按字节控制。出现超大批次拖慢弱网时再加体积上限。
        upto = min(ws.seq, after + limit)
        rows = (await s.execute(
            select(ChangeLog).where(ChangeLog.workspace_id == ws.id, ChangeLog.seq > after, ChangeLog.seq <= upto)
            .order_by(ChangeLog.seq, ChangeLog.ord)
        )).scalars().all()
    batches: list[dict] = []
    for r in rows:
        if not batches or batches[-1]["seq"] != r.seq:
            batches.append({"seq": r.seq, "changes": []})
        batches[-1]["changes"].append({"entity": r.entity, "id": r.entity_id, "deleted": r.deleted, "data": r.data})
    return {"batches": batches, "cursor": upto, "has_more": upto < ws.seq}


class Batch(BaseModel):
    operations: list[Operation] = Field(min_length=1, max_length=100)


@router.post("/operations")
async def operations(body: Batch, request: Request, me=Depends(current)):
    """逐个提交，各自独立成功或失败。前一个冲突后，后续操作照常尝试。"""
    state = request.app.state
    return {"results": [await submit(state.db, state.hub, me.workspace.id, op) for op in body.operations]}


class Ack(BaseModel):
    cursor: int = Field(ge=0)


@router.post("/devices/ack", status_code=204)
async def ack(body: Ack, request: Request, me=Depends(current)):
    async with request.app.state.db.write() as s:
        ws = await _workspace(s, me)
        if body.cursor > ws.seq:
            fail(409, "cursor_invalid", "游标超出已提交进度")
        row = await s.get(DeviceCursor, (ws.id, me.session.device_id))
        if row:
            row.cursor, row.updated_at = body.cursor, now_iso()
        else:
            s.add(DeviceCursor(workspace_id=ws.id, device_id=me.session.device_id, cursor=body.cursor, updated_at=now_iso()))


@router.get("/events")
async def events(request: Request, me=Depends(current)):
    """只推送工作区序号。每次醒来都重新核对会话，停用或登出后立即断流。"""
    db, hub, token, ws_id = request.app.state.db, request.app.state.hub, bearer(request), me.workspace.id

    async def stream():
        signal = hub.subscribe(ws_id)
        last = -1
        try:
            while True:
                signal.clear()
                # 断流时让正在进行的身份查询先归还连接。等待消息和发送数据仍可随时取消。
                with CancelScope(shield=True):
                    who = await resolve_session(db, token)
                if not who or who.user.role == "disabled":
                    yield "event: closed\ndata: {}\n\n"
                    return
                if who.workspace.seq != last:
                    last = who.workspace.seq
                    yield f"data: {json.dumps({'cursor': last})}\n\n"
                else:
                    yield ": keepalive\n\n"
                try:
                    await asyncio.wait_for(signal.wait(), KEEPALIVE)
                except TimeoutError:
                    pass
        finally:
            hub.unsubscribe(ws_id, signal)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"})
