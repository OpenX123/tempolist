"""普通清单会话不能直接升为管理会话。"""
import asyncio
from dataclasses import replace
from uuid import uuid4

import pyotp
import pytest
from sqlalchemy import select, update

from app.admin.mfa import provision
from app.core.config import Settings
from app.core.util import digest, now_iso
from app.models import Session

ADMIN = "/api/v2/admin"
AUTH = "/api/v2/auth"
SESSION = ADMIN + "/session"
ORIGIN = "https://admin.example.test"
HEADER = "X-Admin-Session"
COOKIE = "__Secure-tempolist_admin"


def login_body(boss):
    return {"email": boss.email, "password": boss.password, "device_id": str(uuid4()), "device_name": "管理后台"}


async def test_regular_login_has_no_admin_access(make_user, http):
    boss = await make_user("boss@example.com", "admin")
    signed = await http.post(AUTH + "/login", json=login_body(boss))
    assert signed.status_code == 200
    http.headers["Authorization"] = "Bearer " + signed.json()["token"]
    assert (await http.get(AUTH + "/me")).status_code == 200
    assert (await http.get(ADMIN + "/overview")).status_code == 403
    assert (await http.patch(ADMIN + "/settings", json={"registration": "open"})).status_code == 403


async def test_admin_mfa_and_sensitive_changes(app, http, make_user, tmp_path):
    boss = await make_user("owner@example.com", "admin")
    a = await make_user()
    path = SESSION
    app.state.settings = replace(app.state.settings, public_url=ORIGIN)
    http.base_url = ORIGIN
    http.headers.update({"Origin": ORIGIN, HEADER: "login"})
    body = login_body(boss)
    assert (await http.post(path, json=body)).status_code == 403
    app.state.settings = replace(app.state.settings, admin_mfa_dir=tmp_path / "factors")
    key = await provision(app.state.db, app.state.settings, boss.email)
    assert key.stat().st_mode & 0o077 == 0
    totp = pyotp.TOTP(key.read_text().strip())
    assert (await http.post(path, json=body | {"otp": "invalid"})).status_code == 403
    otp = totp.now()
    replies = await asyncio.gather(*(http.post(path, json=body | {"otp": otp}) for _ in range(2)))
    assert sorted(r.status_code for r in replies) == [200, 403]
    response = next(r for r in replies if r.status_code == 200)
    signed = response.json()
    assert set(signed) == {"user", "site_name", "session_id"}
    header = response.headers["set-cookie"].lower()
    assert all(part in header for part in ("httponly", "secure", "samesite=strict", "path=/api/v2/admin", "max-age=28800"))
    token = http.cookies[COOKIE]
    assert token.startswith("ta_") and token not in response.text
    http.headers[HEADER] = signed["session_id"]
    assert (await http.get(ADMIN + "/overview")).status_code == 200
    async with app.state.db.read() as s:
        session = await s.scalar(select(Session).where(Session.token_hash == digest(token)))
        assert now_iso(hours=7) < session.expires_at <= now_iso(hours=8)
    export = ADMIN + "/users/export"
    assert (await http.get(export)).json()["detail"]["code"] == "admin_reauth"

    async def sensitive():
        return await http.post(ADMIN + f"/users/{a.id}/reset")
    assert (await sensitive()).json()["detail"]["code"] == "admin_reauth"
    assert (await http.post(SESSION + "/confirm", json={"password": "invalid"})).status_code == 400
    assert (await sensitive()).status_code == 403
    assert (await http.post(SESSION + "/confirm", json={"password": boss.password})).status_code == 204
    assert (await http.get(export)).status_code == 200
    assert (await sensitive()).status_code == 200
    async with app.state.db.write() as s:
        await s.execute(update(Session).where(Session.id == session.id).values(admin_confirmed_until=now_iso(seconds=-1)))
    assert (await http.patch(ADMIN + "/settings", json={"registration": "open"})).status_code == 403
    assert (await http.patch(ADMIN + "/users/" + a.id, json={"role": "admin"})).status_code == 403
    key = await provision(app.state.db, app.state.settings, boss.email, rotate=True)
    assert (await http.get(ADMIN + "/overview")).status_code == 401
    http.headers[HEADER] = "login"
    key.parent.chmod(0o755)
    assert (await http.post(path, json=body | {"otp": otp})).status_code == 503
    key.parent.chmod(0o700)
    key.write_text("")
    assert (await http.post(path, json=body | {"otp": otp})).status_code == 503


async def test_admin_cookie_isolation_and_logout(app, http, make_user, tmp_path):
    boss = await make_user("owner@example.com", "admin")
    app.state.settings = replace(app.state.settings, admin_mfa_dir=tmp_path / "keys", public_url=ORIGIN)
    http.base_url = ORIGIN
    key = await provision(app.state.db, app.state.settings, boss.email)
    body = login_body(boss) | {"otp": pyotp.TOTP(key.read_text().strip()).now()}
    for headers in ({HEADER: "login"}, {"Origin": ORIGIN}, {"Origin": "https://other.example.test", HEADER: "login"}):
        assert (await http.post(SESSION, headers=headers, json=body)).status_code == 403
    signed = await http.post(SESSION, headers={"Origin": ORIGIN, HEADER: "login"}, json=body)
    assert signed.status_code == 200
    token = http.cookies[COOKIE]
    marker = {HEADER: signed.json()["session_id"]}
    assert (await http.get(SESSION, headers={HEADER: "restore"})).json() == signed.json()
    assert (await http.get(ADMIN + "/overview", headers=marker)).status_code == 200
    for headers in ({}, {HEADER: "restore"}, {HEADER: "different-session"},
                    {**marker, "Origin": "null"}, {**marker, "Sec-Fetch-Site": "same-site"},
                    {**marker, "Host": "untrusted.example.test"},
                    {**marker, "Origin": "https://other.example.test"}):
        assert (await http.get(ADMIN + "/overview", headers=headers)).status_code == 403
    assert (await http.get(AUTH + "/me")).status_code == 401
    assert (await http.get(AUTH + "/me", headers={"Authorization": "Bearer " + token})).status_code == 401
    for headers in (marker, {**marker, "Origin": "https://other.example.test"}, {HEADER: "obsolete", "Origin": ORIGIN}):
        assert (await http.delete(SESSION, headers=headers)).status_code == 403
    assert (await http.get(ADMIN + "/overview", headers=marker)).status_code == 200
    response = await http.delete(SESSION, headers={**marker, "Origin": ORIGIN})
    assert response.status_code == 204 and COOKIE not in http.cookies
    assert "max-age=0" in response.headers["set-cookie"].lower()
    assert (await http.get(SESSION, headers={HEADER: "restore", "Cookie": f"{COOKIE}={token}"})).status_code == 401


async def test_admin_switch_on_loopback_proxy(app, http, make_user, tmp_path):
    first = await make_user("owner@example.com", "admin")
    second = await make_user("another@example.com", "admin")
    app.state.settings = replace(app.state.settings, admin_mfa_dir=tmp_path / "factors", public_url="http://127.0.0.1:8000")
    origin = "http://127.0.0.1:5174"
    http.base_url = origin
    http.headers.update({"Origin": origin, HEADER: "login"})

    async def login(user):
        key = await provision(app.state.db, app.state.settings, user.email)
        body = login_body(user) | {"otp": pyotp.TOTP(key.read_text().strip()).now()}
        return await http.post(SESSION, json=body)

    signed = await login(first)
    assert signed.status_code == 200
    assert "httponly" in signed.headers["set-cookie"].lower()
    previous = http.cookies["tempolist_admin_dev"]
    changed = await login(second)
    assert changed.json()["user"]["id"] == second.id
    assert (await http.delete(SESSION, headers={HEADER: signed.json()["session_id"]})).status_code == 403
    assert (await http.get(SESSION, headers={HEADER: "restore"})).json() == changed.json()
    headers = {HEADER: "restore", "Cookie": "tempolist_admin_dev=" + previous}
    assert (await http.get(SESSION, headers=headers)).status_code == 401


async def test_old_admin_bearer_cannot_be_used_as_cookie(app, http, make_user):
    user = await make_user("boss@example.com", "admin")
    old = "ts_" + uuid4().hex
    async with app.state.db.write() as s:
        await s.execute(update(Session).where(Session.user_id == user.id).values(token_hash=digest(old)))
    headers = {HEADER: "restore", "Origin": "http://testserver", "Cookie": "tempolist_admin_dev=" + old}
    assert (await http.get(SESSION, headers=headers)).status_code == 401
    assert (await http.get(ADMIN + "/overview", headers={"Authorization": "Bearer " + old})).status_code == 403


def test_public_url(monkeypatch):
    for invalid in ("http://site.example", "http://127.0.0.1.example", "http://127.1", "https://user@site.example",
                    "https://site.example/x", "https://site.example?foo", "https://site.example#"):
        monkeypatch.setenv("PUBLIC_URL", invalid)
        with pytest.raises(ValueError):
            Settings.from_env()
    for valid in ("https://site.example", "http://localhost:3000", "http://127.0.0.1", "http://[::1]:8000"):
        monkeypatch.setenv("PUBLIC_URL", valid + "/")
        assert Settings.from_env().public_url == valid
