"""登录、MCP 及接口分类限流共享滚动窗口。"""
import sqlalchemy as sa
from alembic import op

revision = "0005"
down_revision = "0004"


def upgrade():
    op.create_table("rate_windows",
                    sa.Column("key", sa.String(64), primary_key=True),
                    sa.Column("hits", sa.JSON(), nullable=False),
                    sa.Column("expires_at", sa.BigInteger(), nullable=False))
    op.create_index("ix_rate_windows_expires_at", "rate_windows", ["expires_at"])


def downgrade():
    op.drop_table("rate_windows")
