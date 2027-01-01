"""旧账号仅在成功完成登录后升级散列，无需重置密码。"""
import hashlib
import secrets

import pytest
from sqlalchemy import select, update

from app.core.security import hash_password, verify_password
from app.models import User
from .test_auth import login


def legacy(password):
    salt = secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1)
    return f"scrypt$16384$8$1${salt.hex()}${key.hex()}"


def test_new_cost_and_compatibility():
    password = secrets.token_urlsafe()
    encoded = hash_password(password)
    assert encoded.split("$")[:4] == ["scrypt", "32768", "8", "3"]
    assert verify_password(password, encoded)
    assert verify_password(password, legacy(password))
    assert not verify_password(password, encoded.replace("$32768$", "$65535$"))
    assert not verify_password(password, "invalid")


@pytest.mark.parametrize("role", ["standard", "disabled"])
async def test_lazy_upgrade(app, make_user, http, role):
    account = await make_user(role=role)
    original = legacy(account.password)
    async with app.state.db.write() as s:
        await s.execute(update(User).where(User.id == account.id).values(password_hash=original))

    async def stored():
        async with app.state.db.read() as s:
            return await s.scalar(select(User.password_hash).where(User.id == account.id))

    assert (await login(http, account.email, "wrong")).status_code == 401
    assert await stored() == original
    response = await login(http, account.email, account.password)
    if role == "disabled":
        assert response.status_code == 403 and await stored() == original
        return
    assert response.status_code == 200
    upgraded = await stored()
    assert upgraded != original and verify_password(account.password, upgraded)
    assert (await login(http, account.email, account.password)).status_code == 200
    assert await stored() == upgraded
    assert (await account.client.get("/api/v2/auth/me")).status_code == 200
