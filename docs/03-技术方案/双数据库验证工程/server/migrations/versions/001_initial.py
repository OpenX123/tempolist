from alembic import op
import sqlalchemy as sa

revision = "001"
down_revision = None


def upgrade():
    clock = op.create_table(
        "lab_clock", sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("rev", sa.BigInteger, nullable=False)
    )
    op.bulk_insert(clock, [{"id": 1, "rev": 0}])
    op.create_table(
        "lab_tasks", sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("done", sa.Boolean, nullable=False),
        sa.Column("version", sa.BigInteger, nullable=False),
        sa.Column("seq", sa.BigInteger, nullable=False),
        sa.Column("created", sa.BigInteger, nullable=False),
    )
    op.create_index("ix_lab_tasks_seq", "lab_tasks", ["seq"])
    op.create_table(
        "lab_receipts", sa.Column("operation_id", sa.String(36), primary_key=True),
        sa.Column("payload", sa.Text, nullable=False),
        sa.Column("response", sa.Text, nullable=False),
    )


def downgrade():
    for name in ["lab_receipts", "lab_tasks", "lab_clock"]:
        op.drop_table(name)
