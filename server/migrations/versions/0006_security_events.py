"""账号安全提醒。旧会话和授权不补发通知。"""
import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"


def upgrade():
    op.create_table("security_events",
                    sa.Column("id", sa.String(36), primary_key=True),
                    sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
                    sa.Column("kind", sa.String(32), nullable=False),
                    sa.Column("title", sa.String(80), nullable=False),
                    sa.Column("message", sa.String(300), nullable=False),
                    sa.Column("created_at", sa.String(24), nullable=False),
                    sa.Column("read_at", sa.String(24)))
    op.create_index("ix_security_events_created_at", "security_events", ["created_at"])
    op.create_index("ix_security_events_user_time", "security_events", ["user_id", "created_at", "id"])


def downgrade():
    op.drop_table("security_events")
