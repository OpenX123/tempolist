"""双库测试矩阵。每个用例拿到一份独立的空库，SQLite 与 PostgreSQL 各跑一遍。

PostgreSQL 地址取 TEST_PG_URL，默认 postgresql://postgres@127.0.0.1:55432/postgres，连不上则跳过该组。
"""
import os
import shutil
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import psycopg
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import update

from app.auth.service import create_user, open_session
from app.core.config import Settings
from app.core.site import set_site
from app.core.util import digest, now_iso
from app.models import Session
from app.main import create_app

PG = os.getenv("TEST_PG_URL", "postgresql://postgres@127.0.0.1:55432/postgres")
SERVER = Path(__file__).resolve().parents[1]


def migrate(url: str, revision: str = "head"):
    cfg = Config(str(SERVER / "alembic.ini"))
    cfg.attributes["url"] = url
    command.upgrade(cfg, revision)


def pg_admin(sql: str):
    with psycopg.connect(PG, autocommit=True, connect_timeout=2) as c:
        c.execute(sql)


def pg_url(name: str) -> str:
    return PG.rsplit("/", 1)[0].replace("postgresql://", "postgresql+psycopg://") + "/" + name


@pytest.fixture(scope="session")
def sqlite_template(tmp_path_factory):
    path = tmp_path_factory.mktemp("tpl") / "t.db"
    migrate(f"sqlite+aiosqlite:///{path}")
    return path


@pytest.fixture(scope="session")
def pg_template():
    name = f"tpl_{uuid4().hex[:10]}"
    try:
        pg_admin(f"CREATE DATABASE {name}")
    except psycopg.OperationalError:
        pytest.skip("没有可用的 PostgreSQL 测试实例")
    migrate(pg_url(name))
    yield name
    pg_admin(f"DROP DATABASE {name} WITH (FORCE)")


@pytest.fixture(params=["sqlite", "postgres"])
def database_url(request, tmp_path):
    if request.param == "sqlite":
        path = tmp_path / "test.db"
        shutil.copy(request.getfixturevalue("sqlite_template"), path)
        yield f"sqlite+aiosqlite:///{path}"
    else:
        name = f"t_{uuid4().hex[:12]}"
        pg_admin(f"CREATE DATABASE {name} TEMPLATE {request.getfixturevalue('pg_template')}")
        yield pg_url(name)
        pg_admin(f"DROP DATABASE {name} WITH (FORCE)")


@pytest.fixture
def settings(database_url):
    return Settings(database_url=database_url, public_url="http://testserver")


@pytest.fixture
async def app(settings):
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        yield app


@pytest.fixture
async def http(app):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver") as c:
        yield c


@pytest.fixture
def make_user(app):
    """建一个已登录用户：.client 带会话，.id .workspace_id .token 供断言。站点视为已初始化。"""
    clients = []

    async def make(email="a@example.com", role="standard", password="correct horse", device_id=None):
        async with app.state.db.write() as s:
            await set_site(s, setup_done=True)
            user, ws = await create_user(s, email=email, name=email.split("@")[0], password=password, role=role)
            device_id = device_id or str(uuid4())
            # 管理接口用例从已完成二次验证开始，真实登录及过期另测。
            token = await open_session(s, user, device_id, "test", management=role == "admin")
            if role == "admin":
                marker = await s.scalar(update(Session).where(Session.token_hash == digest(token))
                                        .values(admin_confirmed_until=now_iso(minutes=5)).returning(Session.id))
                headers = {"X-Admin-Session": marker, "Origin": "http://testserver", "Cookie": f"tempolist_admin_dev={token}"}
            else:
                headers = {"Authorization": f"Bearer {token}"}
        client = httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver", headers=headers)
        clients.append(client)
        return SimpleNamespace(client=client, id=user.id, email=email, workspace_id=ws.id, token=token,
                               device_id=device_id, password=password)

    return make


# —— 构造同步操作 ——


def stamp():
    t = now_iso()
    return {"created_at": t, "updated_at": t}


def create(entity, id=None, **data):
    extra = {k: data.pop(k) for k in ("if_absent",) if k in data}
    return {"entity": entity, "id": id or str(uuid4()), "action": "create", "changes": stamp() | data} | extra


def patch(entity, row, **changes):
    """以 row（服务端返回的实体）为原始值生成改动。"""
    return {"entity": entity, "id": row["id"], "action": "update", "base_version": row["version"],
            "changes": changes | {"updated_at": now_iso()}, "base": {k: row[k] for k in changes}}


async def send(user, *mutations, op_id=None):
    body = {"operations": [{"operation_id": op_id or str(uuid4()), "mutations": list(mutations)}]}
    r = await user.client.post("/api/v2/operations", json=body)
    assert r.status_code == 200, r.text
    return r.json()["results"][0]


async def pull(user, after=0):
    r = await user.client.get("/api/v2/changes", params={"after": after})
    assert r.status_code == 200, r.text
    return r.json()
