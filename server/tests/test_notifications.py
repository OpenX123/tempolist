"""账号安全提醒。只用临时库和模拟邮件发送器。"""
import asyncio
from dataclasses import replace
from uuid import uuid4

import pyotp
import pytest
from sqlalchemy import select

from app.admin.mfa import provision
from app.auth.notifications import Notices
from app.core.config import Settings
from app.core.security import fail
from app.models import SecurityEvent

from .test_mcp import grant, set_user
from .test_oauth import refresh, signed_in

AUTH = "/api/v2/auth"
EVENTS = AUTH + "/security-events"
READ = EVENTS + "/read"
USERS = "/api/v2/admin/users"


async def events(user, **params):
    r = await user.client.get(EVENTS, params=params)
    assert r.status_code == 200
    return r.json()


def login(user, device):
    return {"email": user.email, "password": user.password, "device_id": device, "device_name": "模拟设备"}


async def test_new_device_and_account_isolation(make_user, http):
    a, b = await make_user(), await make_user("b@example.com")
    assert (await http.get(EVENTS)).status_code == 401
    assert (await http.post(READ, json={"ids": [str(uuid4())]})).status_code == 401
    assert (await http.post(AUTH + "/login", json=login(a, a.device_id))).status_code == 200
    new = str(uuid4())
    denied = await http.post(AUTH + "/login", json=login(a, new) | {"password": ""})
    assert denied.status_code == 401
    assert (await events(a))["unread"] == 0
    replies = await asyncio.gather(*(http.post(AUTH + "/login", json=login(a, new)) for _ in range(2)))
    assert [r.status_code for r in replies] == [200, 200]
    data = await events(a)
    assert data["unread"] == len(data["items"]) == 1
    row = data["items"][0]
    assert set(row) == {"id", "kind", "created_at", "title", "message", "read_at"}
    assert row["kind"] == "new_device" and not row["read_at"]
    assert new not in str(row)
    assert not (await events(b))["items"]
    assert (await b.client.get(EVENTS, params={"before": row["id"]})).status_code == 404
    assert (await b.client.post(READ, json={"ids": [row["id"]]})).json() == {"unread": 0}
    assert (await events(a))["unread"] == 1
    assert (await a.client.post(READ, json={"ids": [row["id"]]})).json() == {"unread": 0}
    read = (await events(a))["items"][0]["read_at"]
    assert read
    await a.client.post(READ, json={"ids": [row["id"]]})
    assert (await events(a))["items"][0]["read_at"] == read
    assert (await a.client.post(READ, json={"ids": []})).status_code == 422
    assert (await a.client.get(EVENTS, params={"limit": 101})).status_code == 422


async def test_password_and_reset_notice(make_user, http):
    a, boss = await make_user(), await make_user("owner@example.com", "admin")
    r = await a.client.post(AUTH + "/password", json={"old": a.password, "new": str(uuid4())})
    assert r.status_code == 204
    code = (await boss.client.post(f"{USERS}/{a.id}/reset")).json()["code"]
    assert [e["kind"] for e in (await events(a))["items"]] == ["password_changed"]
    new = str(uuid4())
    r = await http.post(AUTH + "/reset", json={"email": a.email, "code": code, "password": new})
    assert r.status_code == 204
    assert (await a.client.get(EVENTS)).status_code == 401
    r = await http.post(AUTH + "/login", json=login(a, a.device_id) | {"password": new})
    a.client.headers["Authorization"] = "Bearer " + r.json()["token"]
    data = await events(a)
    assert [e["kind"] for e in data["items"]] == ["password_reset", "password_changed"]
    assert all(s not in str(data) for s in (new, code))


async def test_grants_and_paging(make_user, http):
    a = await make_user()
    personal = await grant(a)
    pair = (await a.client.post("/api/v2/ai/pairing", json={"name": "测试", "days": 7, "tools": ["list_tasks"]})).json()
    assert (await events(a))["unread"] == 1
    assert (await http.post("/api/v2/pair", json={"code": pair["code"]})).status_code == 200
    assert (await http.post("/api/v2/pair", json={"code": pair["code"]})).status_code == 400
    params, issued = await signed_in(http, a)
    assert (await refresh(http, params, issued["refresh_token"])).status_code == 200
    full = await events(a)
    assert len(full["items"]) == full["unread"] == 3
    assert {row["kind"] for row in full["items"]} == {"ai_granted"}
    assert all(s not in str(full) for s in [personal["token"], pair["code"], issued["access_token"], issued["refresh_token"]])
    first = await events(a, limit=1)
    other = await events(a, limit=2, before=first["items"][0]["id"])
    assert first["has_more"] and not other["has_more"]
    assert first["items"] + other["items"] == full["items"]
    assert (await a.client.post(READ, json={"ids": [r["id"] for r in other["items"]]})).json() == {"unread": 1}


async def test_admin_changes(app, make_user, tmp_path):
    boss, a, b = await make_user("boss@example.com", "admin"), await make_user(), await make_user("b@example.com")
    assert (await boss.client.patch(f"{USERS}/{a.id}", json={"role": "admin"})).status_code == 200
    assert (await boss.client.patch(f"{USERS}/{a.id}", json={"role": "admin"})).status_code == 200
    settings = replace(app.state.settings, admin_mfa_dir=tmp_path / "demo")
    await provision(app.state.db, settings, a.email)
    await provision(app.state.db, settings, a.email, rotate=True)
    r = await boss.client.post(f"{USERS}/roles", json={"role": "standard", "ids": [a.id, b.id]})
    assert r.status_code == 200
    data = await events(a)
    assert data["unread"] == 4
    kinds = {"admin_granted", "admin_revoked", "mfa_bound", "mfa_rotated"}
    assert {e["kind"] for e in data["items"]} == kinds
    assert (await events(b))["unread"] == 0
    async with app.state.db.read() as s:
        rows = list(await s.scalars(select(SecurityEvent).where(SecurityEvent.user_id == boss.id)))
    assert {e.kind for e in rows} == kinds and len(rows) == 4


async def test_management_device_separate_and_grouped_admin_notifications(app, make_user, http, tmp_path):
    boss = await make_user("boss@example.com", "admin")
    a, b = await make_user(), await make_user("b@example.com")
    reply = await boss.client.post(f"{USERS}/roles", json={"role": "admin", "ids": [a.id, b.id]})
    assert reply.status_code == 200 and reply.json()["changed"] == 2
    app.state.settings = replace(app.state.settings, admin_mfa_dir=tmp_path / "demo")
    key = await provision(app.state.db, app.state.settings, a.email)
    totp = pyotp.TOTP(key.read_text().strip())
    body = login(a, a.device_id) | {"otp": totp.now()}
    headers = {"Origin": "http://testserver", "X-Admin-Session": "login"}
    assert (await http.post("/api/v2/admin/session", headers=headers, json=body)).status_code == 200
    # 同一设备标识在清单和后台分别去重。
    assert (await http.post(AUTH + "/login", json=login(a, a.device_id))).status_code == 200
    data = await events(a)
    devices = [r for r in data["items"] if r["kind"] == "new_device"]
    assert len(devices) == 1 and "管理后台" in devices[0]["message"]
    async with app.state.db.read() as s:
        rows = list(await s.scalars(select(SecurityEvent).where(SecurityEvent.user_id == boss.id,
                                                                SecurityEvent.kind == "admin_granted")))
        assert len(rows) == 1 and "2 个" in rows[0].message


async def test_rollback_does_not_mail(app, make_user, monkeypatch):
    a = await make_user()
    await set_user(app, a, email_verified=True)
    app.state.settings = replace(app.state.settings, security_email_enabled=True, smtp_url="smtp://mail.invalid")
    sent = []
    add = Notices.add

    def abort(*args):
        add(*args)
        fail(409, "cancelled", "模拟业务回滚")

    monkeypatch.setattr("app.auth.notifications.send_mail", lambda *args: sent.append(True))
    monkeypatch.setattr(Notices, "add", abort)
    req = {"name": "测试", "days": 7, "tools": ["list_tasks"]}
    assert (await a.client.post("/api/v2/ai/tokens", json=req)).status_code == 409
    assert (await a.client.get("/api/v2/ai/credentials")).json() == []
    assert (await events(a))["unread"] == 0 and not sent


def test_email_opt_in(monkeypatch):
    monkeypatch.delenv("SECURITY_EMAIL_ENABLED", raising=False)
    assert not Settings.from_env().security_email_enabled
    monkeypatch.setenv("SECURITY_EMAIL_ENABLED", "true")
    assert Settings.from_env().security_email_enabled


@pytest.mark.parametrize("verified,enabled,smtp", [(False, True, True), (True, False, True), (True, True, False), (True, True, True)])
async def test_security_mail(app, make_user, monkeypatch, caplog, verified, enabled, smtp):
    a = await make_user()
    calls = []

    def fake(settings, recipient, subject, body):
        calls.append((recipient, subject, body))
        raise OSError("模拟不可显示的底层异常")

    monkeypatch.setattr("app.auth.notifications.send_mail", fake)
    await set_user(app, a, email_verified=verified)
    app.state.settings = replace(app.state.settings, security_email_enabled=enabled, smtp_url="smtp://mail.invalid" if smtp else "")
    cred = await grant(a, name="模拟用户输入")
    assert (await events(a))["unread"] == 1
    if verified and enabled and smtp:
        assert len(calls) == 1 and calls[0][0] == a.email
        assert "模拟用户输入" not in str(calls) and cred["token"] not in str(calls)
        assert "security_mail_failed" in caplog.text
        assert "模拟不可显示" not in caplog.text and a.email not in caplog.text
    else:
        assert not calls
