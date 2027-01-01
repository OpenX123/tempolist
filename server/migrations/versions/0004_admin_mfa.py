"""已有登录会话只保留个人清单权限，管理后台需独立验证。"""
import sqlalchemy as sa
from alembic import op

revision = "0004"
down_revision = "0003"


def upgrade():
    op.add_column("users", sa.Column("admin_factor_id", sa.String(36), nullable=True))
    op.add_column("users", sa.Column("admin_otp_counter", sa.Integer(), nullable=True))
    op.add_column("sessions", sa.Column("admin_verified_at", sa.String(24), nullable=True))
    op.add_column("sessions", sa.Column("admin_confirmed_until", sa.String(24), nullable=True))


def downgrade():
    op.drop_column("sessions", "admin_confirmed_until")
    op.drop_column("sessions", "admin_verified_at")
    op.drop_column("users", "admin_otp_counter")
    op.drop_column("users", "admin_factor_id")
