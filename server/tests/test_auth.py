"""站点初始化、注册登录与账号恢复。编号对应 docs/04-功能规范/01-站点与工作区.md。"""
import asyncio
import os
import re
import signal
import subprocess
import sys
import threading
from contextlib import asynccontextmanager
from dataclasses import replace
from email import message_from_bytes, policy
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select

from app.auth import router as auth
from app.auth.service import create_invite, create_reset
from app.core.site import get_site, set_site
from app.main import create_app
from app.models import Invite, PasswordReset, Session, SiteSetting, User, Workspace

API = "/api/v2"
CODE = re.compile(r"初始化码\S*?：(\S+)")


def device():
    return {"device_id": str(uuid4()), "device_name": "测试设备"}


def setup_body(code, **more):
    return {"code": code, "site_name": "小站", "name": "站长", "email": "Owner@Example.com ", "password": "long enough",
            "registration": "invite", "timezone": "Europe/Berlin"} | device() | more


@asynccontextmanager
async def running(settings):
    """一次完整的进程启停。"""
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://testserver") as c:
            yield app, c


async def login(http, email, password):
    return await http.post(f"{API}/auth/login", json={"email": email, "password": password} | device())


async def configure(app, **values):
    async with app.state.db.write() as s:
        await set_site(s, setup_done=True, **values)


async def count(app, model, *where):
    async with app.state.db.read() as s:
        return (await s.execute(select(func.count()).select_from(model).where(*where))).scalar_one()


async def invite(app, user_id, days=7):
    async with app.state.db.write() as s:
        return await create_invite(s, await s.get(User, user_id), "", days)


async def reset_code(app, user_id, kind="admin"):
    async with app.state.db.write() as s:
        return await create_reset(s, await s.get(User, user_id), kind)


# —— 初始化 ——


async def test_setup_succeeds_once(settings, capsys):  # ACC-01
    async with running(settings) as (_, one):
        capsys.readouterr()
        async with running(settings) as (app, two):  # 第二个进程，共用同一个库
            code = CODE.search(capsys.readouterr().out)[1]
            async with app.state.db.read() as s:
                stored = [r.value for r in (await s.execute(select(SiteSetting))).scalars()]
            assert code not in str(stored), "库里只存摘要"
            r = await two.post(f"{API}/setup", json=setup_body("AAAA-BBBB-CCCC"))
            assert (r.status_code, r.json()["detail"]["code"]) == (403, "setup_code_invalid")
            assert await count(app, User) == 0

            results = await asyncio.gather(*(c.post(f"{API}/setup", json=setup_body(code, email=f"o{i}@example.com"))
                                             for i, c in enumerate([one, two] * 3)))
            assert sorted(r.status_code for r in results) == [200] + [409] * 5
            assert await count(app, User) == 1 and await count(app, User, User.role == "admin") == 1
            made = next(r.json() for r in results if r.status_code == 200)
            assert made["user"]["role"] == "admin" and made["site_name"] == "小站"
            assert made["workspace"]["timezone"] == "Europe/Berlin"
            caps = (await one.get(f"{API}/capabilities")).json()
            assert caps["setup_done"] and caps["instance_id"] == made["instance_id"]
            me = await two.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {made['token']}"})
            assert me.json()["user"] == made["user"]

    capsys.readouterr()
    async with running(settings) as (app, http):  # 重启后入口仍关闭
        assert "初始化码" not in capsys.readouterr().out
        assert (await http.post(f"{API}/setup", json=setup_body(code))).status_code == 409
        assert (await http.get(f"{API}/capabilities")).json()["instance_id"] == made["instance_id"]
        assert await count(app, User) == 1


async def test_restart_before_setup_replaces_code(settings, capsys):  # ACC-01
    async with running(settings) as (_, http):
        old = CODE.search(capsys.readouterr().out)[1]
        instance = (await http.get(f"{API}/capabilities")).json()["instance_id"]
        assert instance
    async with running(settings) as (_, http):
        new = CODE.search(capsys.readouterr().out)[1]
        assert (await http.get(f"{API}/capabilities")).json()["instance_id"] == instance
        assert (await http.post(f"{API}/setup", json=setup_body(old))).status_code == 403
        typed = new.replace("-", " ").lower()  # 手抄时的大小写和分隔不影响
        r = await http.post(f"{API}/setup", json=setup_body(typed))
        assert r.status_code == 200 and r.json()["user"]["email"] == "owner@example.com"


def test_every_worker_prints_the_same_code(database_url):  # ACC-01
    """用部署脚本真实启动两个进程。各打印各的码时，只有后写入的能用。"""
    server = Path(__file__).resolve().parents[1]
    env = os.environ | {"DATABASE_URL": database_url, "PUBLIC_URL": "http://127.0.0.1", "HOST": "127.0.0.1", "PORT": "0",
                        "WORKERS": "2", "PATH": f"{Path(sys.executable).parent}:{os.environ['PATH']}"}
    workers = 1 if database_url.startswith("sqlite") else 2
    run = subprocess.Popen(["sh", "../deploy/entrypoint.sh"], cwd=server, env=env, text=True, start_new_session=True,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    timer = threading.Timer(20, os.killpg, (run.pid, signal.SIGKILL))
    timer.start()
    codes, ready = [], 0
    try:
        for line in run.stdout:
            codes += CODE.findall(line)
            ready += "Application startup complete" in line
            if ready == workers:
                break
    finally:
        timer.cancel()
        os.killpg(run.pid, signal.SIGKILL)
        run.wait()
    assert len(codes) == workers and len(set(codes)) == 1


async def test_bad_setup_input_keeps_code(settings, capsys):
    async with running(settings) as (app, http):
        code = CODE.search(capsys.readouterr().out)[1]
        for bad in ({"password": "short"}, {"email": "nobody"}, {"registration": "all"}, {"timezone": "Mars/Base"}, {"name": " "}):
            r = await http.post(f"{API}/setup", json=setup_body(code, **bad))
            assert r.status_code == 422, bad
            assert r.json()["detail"]["fields"] == list(bad)
        assert await count(app, User) == 0
        assert (await http.post(f"{API}/setup", json=setup_body(code))).status_code == 200


# —— 注册与登录 ——


async def test_registration_modes(app, http, make_user):  # ACC-02
    boss = await make_user("boss@example.com", "admin")

    async def register(email, code=""):
        return await http.post(f"{API}/auth/register", json={
            "email": email, "name": "新人", "password": "long enough", "invite": code, "timezone": "Asia/Tokyo"} | device())

    await configure(app, registration="invite", default_role="readonly")
    assert (await register("a1@example.com")).json()["detail"]["code"] == "invite_invalid"
    assert (await register("a1@example.com", "AAAA-BBBB-CCCC")).status_code == 403
    row, code = await invite(app, boss.id)
    made = await register("A1@Example.com", code)
    assert made.status_code == 200
    data = made.json()
    assert (data["user"]["email"], data["user"]["role"], data["workspace"]["timezone"]) == ("a1@example.com", "readonly", "Asia/Tokyo")
    assert set(data) == {"token", "user", "workspace", "instance_id", "site_name"}
    assert (await http.get(f"{API}/snapshot", headers={"Authorization": f"Bearer {data['token']}"})).json()["items"] == []
    async with app.state.db.read() as s:
        used = await s.get(Invite, row.id)
        assert used.used_by == data["user"]["id"] and used.used_at
    assert (await register("a2@example.com", code)).status_code == 403, "邀请码只能用一次"
    _, expired = await invite(app, boss.id, days=0)
    assert (await register("a2@example.com", expired)).status_code == 403

    await configure(app, registration="closed")
    _, code = await invite(app, boss.id)
    r = await register("a3@example.com", code)
    assert (r.status_code, r.json()["detail"]["code"]) == (403, "registration_closed")
    again = await login(http, "a1@example.com", "long enough")
    assert again.status_code == 200 and again.json()["workspace"] == data["workspace"]

    await configure(app, registration="open")
    assert (await register("a4@example.com")).status_code == 200
    r = await register("a4@example.com")
    assert (r.status_code, r.json()["detail"]["code"]) == (409, "email_taken")


async def test_invite_and_email_are_unique_under_race(app, http, make_user):  # ACC-02
    boss = await make_user("boss@example.com", "admin")
    await configure(app, registration="invite")

    async def register(email, code=""):
        return (await http.post(f"{API}/auth/register", json={
            "email": email, "name": "新人", "password": "long enough", "invite": code} | device())).status_code

    _, code = await invite(app, boss.id)
    assert sorted(await asyncio.gather(*(register(f"r{i}@example.com", code) for i in range(5)))) == [200] + [403] * 4
    _, spare = await invite(app, boss.id)
    assert await register("boss@example.com", spare) == 409
    assert await register("later@example.com", spare) == 200, "注册失败不消耗邀请码"
    await configure(app, registration="open")
    assert sorted(await asyncio.gather(*(register("same@example.com") for _ in range(5)))) == [200] + [409] * 4
    assert await count(app, User) == await count(app, Workspace) == 4


async def test_login_failure_reveals_nothing(http, make_user, monkeypatch):
    a = await make_user()
    off = await make_user("off@example.com", "disabled")
    threads = []
    real = auth.verify_password
    monkeypatch.setattr(auth, "verify_password", lambda *args: (threads.append(threading.current_thread()), real(*args))[1])
    wrong, absent = await login(http, a.email, "not it at all"), await login(http, "nobody@example.com", "not it at all")
    assert wrong.status_code == absent.status_code == 401 and wrong.json() == absent.json()
    assert len(threads) == 2, "邮箱不存在时也做一次散列"
    assert threading.main_thread() not in threads, "散列不占用事件循环"
    assert (await login(http, off.email, "wrong one")).json() == wrong.json()
    r = await login(http, off.email, off.password)
    assert (r.status_code, r.json()["detail"]["code"]) == (403, "disabled")
    assert (await login(http, " A@EXAMPLE.com", a.password)).status_code == 200


async def test_repeated_failures_are_throttled(http, make_user):
    a, b = await make_user(), await make_user("b@example.com")
    results = await asyncio.gather(*(login(http, a.email, "guess number %d" % i) for i in range(14)))
    assert [r.status_code for r in results].count(401) == auth.PER_ACCOUNT
    blocked = await login(http, a.email, a.password)
    assert blocked.status_code == 429 and int(blocked.headers["retry-after"]) > 0
    assert blocked.json()["detail"]["code"] == "too_many"
    assert (await login(http, b.email, b.password)).status_code == 200, "其他账号不受影响"


async def test_success_clears_failures(http, make_user):
    a = await make_user()
    for _ in range(3):
        for _ in range(auth.PER_ACCOUNT - 1):
            assert (await login(http, a.email, "wrong guess")).status_code == 401
        assert (await login(http, a.email, a.password)).status_code == 200


# —— 本人资料与会话 ——


async def test_profile(make_user):
    a = await make_user()
    me = (await a.client.get(f"{API}/auth/me")).json()
    assert me["user"] == {"id": a.id, "email": a.email, "name": "a", "role": "standard"}
    assert me["workspace"] == {"id": a.workspace_id, "timezone": "Asia/Shanghai"} and me["email_verified"] is False
    r = await a.client.patch(f"{API}/auth/me", json={"name": " 小安 ", "timezone": "America/New_York"})
    assert (r.json()["user"]["name"], r.json()["workspace"]["timezone"]) == ("小安", "America/New_York")
    assert (await a.client.patch(f"{API}/auth/me", json={"timezone": "../etc/passwd"})).status_code == 422
    assert (await a.client.patch(f"{API}/auth/me", json={"name": None})).json()["user"]["name"] == "小安"
    assert (await a.client.get(f"{API}/auth/me")).json()["workspace"]["timezone"] == "America/New_York"


async def test_change_password(http, make_user):
    a = await make_user()
    other = (await login(http, a.email, a.password)).json()["token"]
    r = await a.client.post(f"{API}/auth/password", json={"old": "wrong one", "new": "brand new pass"})
    assert (r.status_code, r.json()["detail"]["code"]) == (400, "bad_password")
    assert (await a.client.post(f"{API}/auth/password", json={"old": a.password, "new": "short"})).status_code == 422
    assert (await a.client.post(f"{API}/auth/password", json={"old": a.password, "new": "brand new pass"})).status_code == 204
    assert (await a.client.get(f"{API}/auth/me")).status_code == 200, "当前设备保持登录"
    assert (await http.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {other}"})).status_code == 401
    assert (await login(http, a.email, a.password)).status_code == 401
    assert (await login(http, a.email, "brand new pass")).status_code == 200


async def test_sessions_are_private(http, make_user):
    a, b = await make_user(), await make_user("b@example.com")
    second = (await login(http, a.email, a.password)).json()["token"]
    items = (await a.client.get(f"{API}/auth/sessions")).json()["items"]
    assert [x["current"] for x in items].count(True) == 1 and len(items) == 2
    target = next(x for x in items if not x["current"])
    assert target["device_name"] == "测试设备" and "token_hash" not in target
    assert (await b.client.delete(f"{API}/auth/sessions/{target['id']}")).status_code == 404
    assert (await a.client.delete(f"{API}/auth/sessions/{target['id']}")).status_code == 204
    assert (await http.get(f"{API}/auth/me", headers={"Authorization": f"Bearer {second}"})).status_code == 401
    assert len((await a.client.get(f"{API}/auth/sessions")).json()["items"]) == 1


async def test_logout_ends_stream(app, make_user):
    a = await make_user()
    stream = asyncio.create_task(a.client.get(f"{API}/events"))
    while not app.state.hub._waiters:
        await asyncio.sleep(0.01)
    assert (await a.client.post(f"{API}/auth/logout")).status_code == 204
    assert "event: closed" in (await asyncio.wait_for(stream, 3)).text
    assert (await a.client.get(f"{API}/auth/me")).status_code == 401
    assert (await a.client.post(f"{API}/auth/logout")).status_code == 204, "重复退出不报错"


# —— 恢复 ——


async def test_reset_code_is_bound_and_single_use(app, http, make_user):  # ACC-03
    a, b = await make_user(), await make_user("b@example.com")
    code = await reset_code(app, a.id)

    async def reset(email, code, password="brand new pass"):
        return await http.post(f"{API}/auth/reset", json={"email": email, "code": code, "password": password})

    for email in (b.email, "nobody@example.com"):
        r = await reset(email, code)
        assert (r.status_code, r.json()["detail"]["code"]) == (400, "code_invalid")
    assert (await login(http, b.email, b.password)).status_code == 200
    results = await asyncio.gather(*(reset(a.email, code, f"brand new {i}") for i in range(4)))
    assert sorted(r.status_code for r in results) == [204, 400, 400, 400]
    won = next(i for i, r in enumerate(results) if r.status_code == 204)
    assert (await a.client.get(f"{API}/auth/me")).status_code == 401, "旧会话全部失效"
    assert (await b.client.get(f"{API}/auth/me")).status_code == 200
    assert (await login(http, a.email, a.password)).status_code == 401
    assert (await login(http, a.email, f"brand new {won}")).status_code == 200


async def test_reset_codes_expire_together(app, http, make_user):  # ACC-03
    a = await make_user()
    first, second = await reset_code(app, a.id), await reset_code(app, a.id)
    body = {"email": a.email, "password": "brand new pass"}
    assert (await http.post(f"{API}/auth/reset", json=body | {"code": second})).status_code == 204
    assert (await http.post(f"{API}/auth/reset", json=body | {"code": first})).status_code == 400
    late = await reset_code(app, a.id)
    async with app.state.db.write() as s:
        for row in (await s.execute(select(PasswordReset).where(PasswordReset.used_at.is_(None)))).scalars():
            row.expires_at = "2020-01-01T00:00:00.000Z"
    assert (await http.post(f"{API}/auth/reset", json=body | {"code": late})).status_code == 400
    guesses = [await http.post(f"{API}/auth/reset", json=body | {"code": f"AAAA-{i:04d}-AAAA"}) for i in range(12)]
    assert guesses[-1].status_code == 429


async def test_forgot_without_mail(http, make_user):  # ACC-04
    a = await make_user()
    for email in (a.email, "nobody@example.com"):
        r = await http.post(f"{API}/auth/forgot", json={"email": email})
        assert (r.status_code, r.json()["detail"]["code"]) == (409, "mail_disabled")
        assert "管理员" in r.json()["detail"]["message"]
    assert (await a.client.post(f"{API}/auth/verify-email", json={})).status_code == 409


@pytest.fixture
async def mailbox():
    """最小 SMTP 收件端。"""
    letters = []

    async def serve(reader, writer):
        def say(line):
            writer.write(line.encode() + b"\r\n")

        say("220 test")
        while line := (await reader.readline()).decode().strip():
            verb = line.split()[0].upper()
            if verb == "DATA":
                say("354 go")
                raw = await reader.readuntil(b"\r\n.\r\n")
                letters.append(message_from_bytes(raw[:-3], policy=policy.default))
            say("221 bye" if verb == "QUIT" else "250 ok")
            if verb == "QUIT":
                break
        writer.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    yield f"smtp://127.0.0.1:{server.sockets[0].getsockname()[1]}", letters
    server.close()


@pytest.fixture
def settings(settings, request):
    if "mailbox" not in request.fixturenames:
        return settings
    return replace(settings, smtp_url=request.getfixturevalue("mailbox")[0], smtp_from="时序清单 <noreply@example.com>")


async def test_mail_recovery(app, http, make_user, mailbox):  # ACC-04
    letters = mailbox[1]
    a, b = await make_user(), await make_user("b@example.com")

    async def forgot(email):
        r = await http.post(f"{API}/auth/forgot", json={"email": email})
        return r.status_code, r.content

    same = await forgot("nobody@example.com")
    assert same[0] == 204 and await forgot(a.email) == same and letters == [], "邮箱未确认时不发信，对外响应一致"

    assert (await a.client.post(f"{API}/auth/verify-email", json={})).status_code == 200
    code = re.search(r"[0-9A-Z]{4}(-[0-9A-Z]{4}){2}", letters[-1].get_content())[0]
    assert letters[-1]["to"] == a.email
    assert (await b.client.post(f"{API}/auth/verify-email", json={"code": code})).status_code == 400
    r = await http.post(f"{API}/auth/reset", json={"email": a.email, "code": code, "password": "brand new pass"})
    assert r.status_code == 400, "邮箱确认码不能用来改密码"
    assert (await a.client.post(f"{API}/auth/verify-email", json={"code": code})).json()["email_verified"] is True
    assert (await a.client.get(f"{API}/auth/me")).json()["email_verified"] is True

    assert await forgot(a.email) == same and len(letters) == 2
    link = httpx.URL(re.search(r"http\S+", letters[-1].get_content())[0].replace("/#/reset", "/"))
    assert letters[-1]["to"] == a.email and link.params["email"] == a.email
    body = {"email": a.email, "code": link.params["code"], "password": "brand new pass"}
    assert (await http.post(f"{API}/auth/reset", json=body | {"email": b.email})).status_code == 400
    assert (await http.post(f"{API}/auth/reset", json=body)).status_code == 204
    assert (await http.post(f"{API}/auth/reset", json=body)).status_code == 400, "原链接不能再用"
    assert (await login(http, a.email, "brand new pass")).status_code == 200
    assert await count(app, Session, Session.user_id == b.id, Session.revoked_at.is_(None)) == 1


async def test_mail_failure(app, http, make_user):
    a = await make_user()
    app.state.settings = replace(app.state.settings, smtp_url="smtp://127.0.0.1:1")
    r = await a.client.post(f"{API}/auth/verify-email", json={})
    assert (r.status_code, r.json()["detail"]["code"]) == (502, "mail_failed")
    async with app.state.db.write() as s:
        (await s.get(User, a.id)).email_verified = True
        assert (await get_site(s))["setup_done"]
    assert (await http.post(f"{API}/auth/forgot", json={"email": a.email})).status_code == 204, "发信失败也不对外泄露"
