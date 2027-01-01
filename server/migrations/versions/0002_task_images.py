"""任务图片引用。保留数据库默认值，使升级前的任务和旧写入都得到空数组。"""
import sqlalchemy as sa
from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade():
    op.add_column("tasks", sa.Column("images", sa.JSON(), nullable=False, server_default="[]"))


def downgrade():
    op.drop_column("tasks", "images")
