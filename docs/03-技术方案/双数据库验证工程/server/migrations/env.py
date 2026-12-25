import asyncio
from alembic import context
from server.database import engine, sqlite


def upgrade(conn):
    context.configure(connection=conn, render_as_batch=sqlite, transactional_ddl=True)
    with context.begin_transaction():
        context.run_migrations()


async def run():
    async with engine.connect() as conn:
        await conn.run_sync(upgrade)
    await engine.dispose()


asyncio.run(run())
