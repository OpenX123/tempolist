"""增量保留期（SYN-09）和失效记录与日志的手动分批清理。"""
import json
import os
import subprocess
import sys
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from app.core.util import digest, now_iso
from app.models import (AuditLog, ChangeLog, Credential, History, Invite, McpCallLog, OAuthClient, OAuthCode, OAuthToken,
                        PairingCode, PasswordReset, Receipt, SecurityEvent, Session, Task, TransferGrant)
from app.ops import retention
from app.ops.service import Refused
from app.sync.retention import prune

from .conftest import SERVER, create, pull, send


async def test_old_changes_pruned_but_receipts_kept(make_user, app):
    a, b = await make_user("a@example.com"), await make_user("b@example.com")
    first = create("task", title="早期")
    op = "11111111-1111-4111-8111-111111111111"
    await send(a, first, op_id=op)
    for i in range(3):
        await send(a, create("task", title=f"t{i}"))
    await send(b, create("task", title="B 的近期任务"))
    async with app.state.db.write() as s:
        await s.execute(update(ChangeLog).where(ChangeLog.workspace_id == a.workspace_id, ChangeLog.seq <= 2)
                        .values(created_at="2026-01-01T00:00:00.000Z"))
    await prune(app.state.db, days=90)

    stale = await a.client.get("/api/v2/changes", params={"after": 1})
    assert stale.status_code == 410 and stale.json()["detail"]["code"] == "cursor_expired"
    assert [x["seq"] for x in (await pull(a, 2))["batches"]] == [3, 4], "保留期内的增量仍可续拉"
    assert len((await pull(b))["batches"]) == 1, "其他账号不受影响"
    assert len((await a.client.get("/api/v2/snapshot")).json()["items"]) == 4, "任务本身不删除"
    assert (await send(a, first, op_id=op))["status"] == "duplicate", "长期离线后的重放仍能识别"
    async with app.state.db.read() as s:
        assert (await s.execute(select(func.count()).select_from(Receipt).where(Receipt.workspace_id == a.workspace_id))).scalar_one() == 4
    await prune(app.state.db, days=90)
    assert (await pull(a, 4))["batches"] == []


def uid():
    return str(uuid4())


async def test_retention_only_removes_invalid_entries(app, make_user, database_url, tmp_path):
    user = await make_user()
    await send(user, create("task", title="需要保留"))
    expired, live, recent = now_iso(days=-40), now_iso(days=5), now_iso(days=-20)
    async with app.state.db.write() as s:
        s.add(History(id=uid(), workspace_id=user.workspace_id, task_id=await s.scalar(select(Task.id)),
                      version=1, seq=1, created_at=expired, updated_at=expired, action="create", detail={}))
        for model in (Task, History, Receipt):
            await s.execute(update(model).values(created_at=expired))
        for date in (expired, live, recent):
            s.add(Session(id=uid(), user_id=user.id, token_hash=digest(uid()), device_id=uid(), created_at=expired,
                          expires_at=live, revoked_at=date if date != live else None))
            s.add(Invite(id=uid(), code_hash=digest(uid()), created_by=user.id, created_at=expired, expires_at=date))
            s.add(PasswordReset(id=uid(), user_id=user.id, code_hash=digest(uid()), kind="verify",
                                created_at=expired, expires_at=date))
            s.add(PairingCode(id=uid(), user_id=user.id, code_hash=digest(uid()), name="测试", tools=[],
                              created_at=expired, expires_at=date))
            s.add(TransferGrant(id=uid(), user_id=user.id, code_hash=digest(uid()), challenge=uid(), source_origin="",
                                created_at=expired, used_at=expired, expires_at=date))
    plan = tmp_path / "plan.json"
    preview = await retention.run(database_url, plan=plan)
    assert preview["deleted"] == 0
    assert sum(preview["counts"].values()) == 5
    assert not plan.stat().st_mode & 0o077
    assert user.id not in plan.read_text()
    other = tmp_path / "other.json"
    other.write_text(json.dumps(json.loads(plan.read_text()) | {"instance": uid()}))
    with pytest.raises(Refused):
        await retention.run(database_url, apply=other)
    with pytest.raises(Refused):
        await retention.run(database_url, apply=plan, invalid_days=31)
    report = await retention.run(database_url, apply=plan)
    assert report["deleted"] == 5
    with pytest.raises(Refused):
        await retention.run(database_url, apply=plan)
    async with app.state.db.read() as s:
        for model in (Invite, PasswordReset, PairingCode, TransferGrant):
            assert set(await s.scalars(select(model.expires_at))) == {live, recent}
        assert len(list(await s.scalars(select(Session.id)))) == 3
        for model in (Task, History, Receipt):
            assert await s.scalar(select(model.created_at)) == expired


async def test_archive_before_delete_and_recheck_changes(app, make_user, database_url, tmp_path, monkeypatch):
    user = await make_user()
    old = now_iso(days=-366)
    recent = now_iso(days=-89)
    session = app.state.db
    async with session.write() as s:
        for date in (old, recent, now_iso(days=-364)):
            s.add(AuditLog(action="user.role", before={"role": "web"}, after={"role": "admin"}, created_at=date))
            s.add(McpCallLog(user_id=user.id, tool="get_task", result="ok", created_at=date))
            s.add(SecurityEvent(id=uid(), user_id=user.id, kind="role", title="权限变更", message="测试", created_at=date))
    plan, out = tmp_path / "summary.json", tmp_path / "audit.json"
    stats = await retention.run(database_url, plan=plan)
    assert stats["counts"]["audit_logs"] == 1
    assert stats["counts"]["security_events"] == stats["counts"]["mcp_call_logs"] == 2
    assert "user.role" not in plan.read_text()
    with pytest.raises(Refused):
        await retention.run(database_url, apply=plan)
    out.write_text("已有归档")
    with pytest.raises(FileExistsError):
        await retention.run(database_url, apply=plan, archive=out)
    assert out.read_text() == "已有归档"
    with monkeypatch.context() as m:
        def full(_):
            raise OSError("磁盘已满")

        m.setattr(os, "fsync", full)
        with pytest.raises(OSError):
            await retention.run(database_url, apply=plan, archive=tmp_path / "full.json")
    async with session.write() as s:
        assert len(list(await s.scalars(select(AuditLog.id)))) == 3
        assert len(list(await s.scalars(select(McpCallLog.id)))) == 3
        await s.execute(update(AuditLog).where(AuditLog.created_at == old).values(target_label="内容已改变"))
    final = tmp_path / "final.json"
    with pytest.raises(Refused):
        await retention.run(database_url, apply=plan, archive=final)
    assert not final.exists()
    new = tmp_path / "new.json"
    await retention.run(database_url, plan=new)
    assert (await retention.run(database_url, apply=new, archive=final))["deleted"] == 5
    archived, = json.loads(final.read_text())["audit_logs"]
    assert archived["target_label"] == "内容已改变" and archived["before"] == {"role": "web"}
    assert not final.stat().st_mode & 0o077
    async with session.read() as s:
        assert await s.get(AuditLog, archived["id"]) is None
        assert list(await s.scalars(select(McpCallLog.created_at))) == [recent]
        assert list(await s.scalars(select(SecurityEvent.created_at).where(SecurityEvent.kind == "role"))) == [recent]


async def test_retention_preserves_replay_protection_and_long_lived_grants(app, make_user, database_url, tmp_path):
    user = await make_user()
    old, live = now_iso(days=-60), now_iso(days=5)
    dead, active, personal, revoked = uid(), uid(), uid(), uid()
    unused, used = digest(uid()), digest(uid())
    async with app.state.db.write() as s:
        s.add(OAuthClient(id="client", name="未注销", redirect_uris=[], created_at=old))
        await s.flush()
        for key, date in ((active, live), (dead, old)):
            s.add(Credential(id=key, user_id=user.id, kind="oauth", client_id="client", name="", tools=[],
                             created_at=old, expires_at=date))
        for key in [personal, revoked]:
            s.add(Credential(id=key, user_id=user.id, kind="pat", name="", tools=[], created_at=old,
                             revoked_at=old if key == revoked else None))
        await s.flush()
        for key, date in ((active, live), (dead, old), (dead, old)):
            s.add(OAuthToken(token_hash=digest(uid()), credential_id=key, kind="refresh", used_at=old, expires_at=date))
        for mark in [unused, used]:
            s.add(OAuthCode(code_hash=mark, client_id="client", user_id=user.id, redirect_uri="", challenge="",
                            resource="", tools=[], expires_at=old, used_at=old if mark == used else None))
    # 单次只能清理一个令牌，父授权必须等所有关联令牌一并清理后才可删除。
    for i in range(2):
        plan = tmp_path / f"plan-{i}"
        report = await retention.run(database_url, plan=plan, batch=1)
        assert report["counts"]["oauth_tokens"] == 1
        await retention.run(database_url, apply=plan, batch=1)
        async with app.state.db.read() as s:
            assert bool(await s.get(Credential, dead)) == (i == 0)
    async with app.state.db.read() as s:
        assert await s.get(OAuthClient, "client")
        assert set(await s.scalars(select(Credential.id))) == {personal, active}
        assert list(await s.scalars(select(OAuthToken.credential_id))) == [active]
        assert await s.get(OAuthCode, used)
        assert not await s.get(OAuthCode, unused)


async def test_retention_command_previews_by_default(app, database_url, tmp_path):
    async with app.state.db.write() as s:
        s.add(AuditLog(action="test", created_at=now_iso(days=-10)))

    def run(*options, ok=True):
        proc = subprocess.run([sys.executable, "-B", "-m", "app.ops", "retention", *options], cwd=SERVER,
                              env={**os.environ, "DATABASE_URL": database_url}, capture_output=True)
        assert (proc.returncode == 0) == ok
        if ok:
            return json.loads(proc.stdout)

    plan, archive = tmp_path / "plan", tmp_path / "archive"
    assert run()["counts"]["audit_logs"] == 0
    assert run("--audit-days", "7")["deleted"] == 0
    assert run("--audit-days", "7", "--plan", plan)["counts"]["audit_logs"] == 1
    run("--audit-days", "0", ok=False)
    run("--batch", "501", ok=False)
    run("--apply", plan, "--audit-archive", archive, ok=False)
    assert not archive.exists()
    assert run("--apply", plan, "--audit-days", "7", "--audit-archive", archive)["deleted"] == 1
