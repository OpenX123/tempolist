import asyncio

from alembic import context

from app.core.config import Settings
from app.core.db import Database
from app.models import Base


def migrate(conn):
    context.configure(connection=conn, target_metadata=Base.metadata, render_as_batch=conn.dialect.name == "sqlite")
    with context.begin_transaction():
        context.run_migrations()


async def run():
    db = Database(context.config.attributes.get("url") or Settings.from_env().database_url)
    async with db.engine.begin() as conn:
        await conn.run_sync(migrate)
    await db.dispose()


if conn := context.config.attributes.get("connection"):
    migrate(conn)
else:
    asyncio.run(run())
