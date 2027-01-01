"""跨日排期的最后一天。旧任务保持同日。"""
import sqlalchemy as sa
from alembic import op

revision = "0003"
down_revision = "0002"


def upgrade():
    op.add_column("tasks", sa.Column("end_date", sa.String(10), nullable=True))


def downgrade():
    op.drop_column("tasks", "end_date")
