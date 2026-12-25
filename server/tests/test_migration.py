"""初始迁移已冻结：以后改模型必须新增迁移，不能悄悄改变旧迁移的含义。"""
import sqlite3

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import Column, Integer, Table

from app.core.db import Database
from app.models import Base

from .conftest import migrate


async def test_migrated_database_matches_models(database_url):
    db = Database(database_url)
    async with db.engine.connect() as conn:
        diff = await conn.run_sync(lambda c: compare_metadata(MigrationContext.configure(c), Base.metadata))
    await db.dispose()
    assert diff == []


def test_later_model_changes_do_not_leak_into_initial_migration(tmp_path):
    later = Table("later_feature", Base.metadata, Column("id", Integer, primary_key=True))
    try:
        migrate(f"sqlite+aiosqlite:///{tmp_path / 'a.db'}")
    finally:
        Base.metadata.remove(later)
    with sqlite3.connect(tmp_path / "a.db") as c:
        assert ("later_feature",) not in c.execute("SELECT name FROM sqlite_master").fetchall()
