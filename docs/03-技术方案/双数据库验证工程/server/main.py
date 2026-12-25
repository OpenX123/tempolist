"""Single-space, loopback-only contract example. Run one ASGI worker."""
import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .database import engine, head, sqlite


class Changes(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str | None = Field(default=None, min_length=1, max_length=200)
    done: StrictBool | None = None


class Operation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation_id: UUID
    task_id: UUID
    base_version: int = Field(ge=0, lt=2**53, strict=True)
    changes: Changes

    @model_validator(mode="after")
    def validate_patch(self):
        values = self.changes.model_dump(exclude_unset=True)
        if not values or None in values.values() or (not self.base_version and not self.changes.title):
            raise ValueError("创建任务需要标题，变更字段不能为空")
        return self


@asynccontextmanager
async def lifespan(app):
    async with engine.connect() as c:
        await head(c)
    app.state.listeners = set()
    yield
    await engine.dispose()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])


@app.middleware("http")
async def local_only(request: Request, next_handler):
    from fastapi.responses import JSONResponse
    if request.headers.get("origin") not in (None, "http://" + request.headers.get("host", ""),
                                             "http://127.0.0.1:5173", "http://localhost:5173"):
        return JSONResponse({"detail": "仅限本机同源请求"}, status_code=403)
    response = await next_handler(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


def normalized(row):
    return dict(id=row.id, title=row.title, done=bool(row.done), version=row.version)


async def snapshot(after: int):
    async with engine.begin() as c:
        if not sqlite:
            await c.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
        cursor = await head(c)
        if after > cursor:
            raise HTTPException(409, "游标无效，请重新初始化")
        rows = await c.execute(text(
            "SELECT id,title,done,version FROM lab_tasks "
            "WHERE seq>:after AND seq<=:cursor ORDER BY created DESC"
        ), {"after": after, "cursor": cursor})
        return {"items": [normalized(row) for row in rows], "cursor": cursor}


@app.get("/api/tasks")
async def tasks():
    return await snapshot(0)


@app.get("/api/changes")
async def changes(after: int = Query(ge=0, lt=2**63)):
    return await snapshot(after)


async def apply(c, op: Operation):
    # First statement must be a write. Serializes receipt checks and sequence
    # allocation on both backends, and lets rollbacks release the whole write.
    await c.execute(text("UPDATE lab_clock SET rev=rev WHERE id=1"))
    ids = {"key": str(op.operation_id), "id": str(op.task_id)}
    payload = json.dumps(op.model_dump(mode="json", exclude_unset=True), sort_keys=True)
    prior = (await c.execute(text(
        "SELECT payload,response FROM lab_receipts WHERE operation_id=:key"
    ), ids)).first()
    if prior:
        if prior.payload != payload:
            raise HTTPException(409, "同一操作编号对应不同内容")
        return json.loads(prior.response), False
    row = (await c.execute(text("SELECT * FROM lab_tasks WHERE id=:id"), ids)).first()
    if (row.version if row else 0) != op.base_version:
        raise HTTPException(409, {"reason": "版本冲突", "current": normalized(row) if row else None})
    await c.execute(text("UPDATE lab_clock SET rev=rev+1 WHERE id=1"))
    cursor = await head(c)
    task = dict(id=ids["id"], version=op.base_version + 1,
                title=op.changes.title if op.changes.title is not None else row.title,
                done=op.changes.done if op.changes.done is not None else bool(row and row.done))
    if row:
        stmt = "UPDATE lab_tasks SET title=:title,done=:done,version=:version,seq=:seq WHERE id=:id AND version=:base"
    else:
        stmt = "INSERT INTO lab_tasks(id,title,done,version,seq,created) VALUES(:id,:title,:done,:version,:seq,:seq)"
    changed = await c.execute(text(stmt), {**task, "seq": cursor, "base": op.base_version})
    if changed.rowcount != 1:
        raise HTTPException(409, "请重新读取")
    response = {"task": task, "cursor": cursor}
    await c.execute(text("INSERT INTO lab_receipts(operation_id,payload,response) VALUES(:key,:payload,:result)"),
                    {**ids, "payload": payload, "result": json.dumps(response)})
    return response, True


@app.post("/api/operations")
async def write(op: Operation, request: Request):
    try:
        async with engine.begin() as c:
            result, notify = await apply(c, op)
    except OperationalError as exc:
        if sqlite and "locked" in str(exc).lower():
            raise HTTPException(503, "写入繁忙，使用相同操作编号重试", headers={"Retry-After": "1"}) from exc
        raise
    if notify:
        for event in request.app.state.listeners:
            event.set()
    return result


@app.get("/api/events")
async def events(request: Request):
    async def stream():
        signal = asyncio.Event()
        listeners = request.app.state.listeners
        listeners.add(signal)
        last = -1
        try:
            while True:
                signal.clear()
                async with engine.connect() as c:
                    cursor = await head(c)
                if last != cursor:
                    yield 'data: ' + json.dumps({"cursor": cursor}) + '\n\n'
                    last = cursor
                else:
                    yield ': keepalive\n\n'
                try:
                    await asyncio.wait_for(signal.wait(), timeout=25)
                except TimeoutError:
                    pass
        finally:
            listeners.discard(signal)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})


dist = Path(__file__).resolve().parents[1] / "web" / "dist"
if dist.exists():
    app.mount("/", StaticFiles(directory=dist, html=True), name="web")

