"""全部数据表。时间一律为 UTC ISO 字符串（core.util.iso），两种方言行为一致。

同步实体以 (workspace_id, id) 为主键：同一份备份可以导入两个账号，实体 ID 只在工作区内唯一。
"""
from sqlalchemy import JSON, BigInteger, Boolean, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

Id = String(36)
Ts = String(24)
Hash = String(64)


class Base(DeclarativeBase):
    pass


# —— 站点与身份 ——


class RateWindow(Base):
    """同站点所有进程共用的短期限流计数，键只保留摘要。"""

    __tablename__ = "rate_windows"
    key: Mapped[str] = mapped_column(Hash, primary_key=True)
    hits: Mapped[list] = mapped_column(JSON)
    expires_at: Mapped[int] = mapped_column(BigInteger, index=True)  # UTC 毫秒，供过期清理


class SiteSetting(Base):
    """键值配置，键与默认值见 core/site.py。"""

    __tablename__ = "site_settings"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[object] = mapped_column(JSON, nullable=True)


class User(Base):
    __tablename__ = "users"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    email: Mapped[str] = mapped_column(String(254), unique=True)  # 已转小写
    name: Mapped[str] = mapped_column(String(80))
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16))  # admin | standard | readonly | web | disabled
    mcp_mode: Mapped[str] = mapped_column(String(8), default="read")  # off | read | write
    email_verified: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[str] = mapped_column(Ts)
    last_seen_at: Mapped[str | None] = mapped_column(Ts)
    admin_factor_id: Mapped[str | None] = mapped_column(Id)  # 仅指向服务器私有文件，数据库不保存验证器密钥
    admin_otp_counter: Mapped[int | None] = mapped_column(Integer)


class Session(Base):
    __tablename__ = "sessions"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    token_hash: Mapped[str] = mapped_column(Hash, unique=True)
    device_id: Mapped[str] = mapped_column(Id)
    device_name: Mapped[str] = mapped_column(String(80), default="")
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str] = mapped_column(Ts)
    revoked_at: Mapped[str | None] = mapped_column(Ts)
    admin_verified_at: Mapped[str | None] = mapped_column(Ts)
    admin_confirmed_until: Mapped[str | None] = mapped_column(Ts)


class SecurityEvent(Base):
    """账号安全提醒只保存固定提示文案，不保留会话凭据、邮件地址和设备标识。"""

    __tablename__ = "security_events"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    kind: Mapped[str] = mapped_column(String(32))
    title: Mapped[str] = mapped_column(String(80))
    message: Mapped[str] = mapped_column(String(300))
    created_at: Mapped[str] = mapped_column(Ts, index=True)
    read_at: Mapped[str | None] = mapped_column(Ts)
    __table_args__ = (Index("ix_security_events_user_time", "user_id", "created_at", "id"),)


class Invite(Base):
    __tablename__ = "invite_codes"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    code_hash: Mapped[str] = mapped_column(Hash, unique=True)
    note: Mapped[str] = mapped_column(String(80), default="")
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    used_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)


class PasswordReset(Base):
    __tablename__ = "password_resets"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    code_hash: Mapped[str] = mapped_column(Hash, unique=True)
    kind: Mapped[str] = mapped_column(String(8))  # admin | email | verify，verify 只确认邮箱
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)


class Workspace(Base):
    __tablename__ = "workspaces"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), unique=True)
    timezone: Mapped[str] = mapped_column(String(64), default="Asia/Shanghai")
    seq: Mapped[int] = mapped_column(Integer, default=0)  # 工作区内最后已提交序号，写事务以更新本行取锁
    min_seq: Mapped[int] = mapped_column(Integer, default=0)  # 早于它的增量已清理，游标更旧时需重建快照


class DeviceCursor(Base):
    __tablename__ = "device_cursors"
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), primary_key=True)
    device_id: Mapped[str] = mapped_column(Id, primary_key=True)
    cursor: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[str] = mapped_column(Ts)


# —— 同步实体。字段契约见 sync/schema.py ——


class Entity:
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), primary_key=True)
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    version: Mapped[int] = mapped_column(Integer)
    seq: Mapped[int] = mapped_column(Integer)  # 最后一次改动所在的提交序号
    created_at: Mapped[str] = mapped_column(Ts)
    updated_at: Mapped[str] = mapped_column(Ts)


class Task(Entity, Base):
    __tablename__ = "tasks"
    list_id: Mapped[str | None] = mapped_column(Id)
    parent_id: Mapped[str | None] = mapped_column(Id)
    title: Mapped[str] = mapped_column(String(500))
    description: Mapped[str] = mapped_column(Text, default="")
    images: Mapped[list] = mapped_column(JSON, default=list, server_default="[]")
    status: Mapped[str] = mapped_column(String(10))
    priority: Mapped[int] = mapped_column(Integer)
    progress: Mapped[int] = mapped_column(Integer)
    is_pinned: Mapped[bool] = mapped_column(Boolean)
    is_example: Mapped[bool] = mapped_column(Boolean)
    due_date: Mapped[str | None] = mapped_column(String(10))
    end_date: Mapped[str | None] = mapped_column(String(10))
    start_time: Mapped[str | None] = mapped_column(String(5))
    end_time: Mapped[str | None] = mapped_column(String(5))
    timezone: Mapped[str] = mapped_column(String(64))
    remind_before: Mapped[int | None] = mapped_column(Integer)
    remind_time: Mapped[str | None] = mapped_column(String(5))
    repeat: Mapped[str | None] = mapped_column(String(10))
    repeat_anchor: Mapped[str | None] = mapped_column(String(10))
    series_id: Mapped[str | None] = mapped_column(Id)
    prev_id: Mapped[str | None] = mapped_column(Id)
    reschedule_count: Mapped[int] = mapped_column(Integer)
    # shortcut: 标签用 JSON 数组存，按标签筛选在应用层做。单工作区到十万级任务再拆 task_tags 关联表。
    tag_ids: Mapped[list] = mapped_column(JSON)
    sort_order: Mapped[int] = mapped_column(Integer)
    completed_at: Mapped[str | None] = mapped_column(Ts)
    deleted_at: Mapped[str | None] = mapped_column(Ts)
    __table_args__ = (
        Index("ix_tasks_due", "workspace_id", "status", "due_date"),
        Index("ix_tasks_list", "workspace_id", "list_id"),
        Index("ix_tasks_parent", "workspace_id", "parent_id"),
    )


class TaskList(Entity, Base):
    __tablename__ = "task_lists"
    name: Mapped[str] = mapped_column(String(100))
    icon: Mapped[str] = mapped_column(String(16))
    color: Mapped[str] = mapped_column(String(16))
    sort_order: Mapped[int] = mapped_column(Integer)


class Tag(Entity, Base):
    __tablename__ = "tags"
    name: Mapped[str] = mapped_column(String(100))
    color: Mapped[str] = mapped_column(String(16))
    sort_order: Mapped[int] = mapped_column(Integer)


class Filter(Entity, Base):
    __tablename__ = "filters"
    name: Mapped[str] = mapped_column(String(100))
    criteria: Mapped[dict] = mapped_column(JSON)
    sort_order: Mapped[int] = mapped_column(Integer)


class ChecklistItem(Entity, Base):
    __tablename__ = "checklist_items"
    task_id: Mapped[str] = mapped_column(Id)
    title: Mapped[str] = mapped_column(String(500))
    is_done: Mapped[bool] = mapped_column(Boolean)
    sort_order: Mapped[int] = mapped_column(Integer)
    __table_args__ = (Index("ix_checklist_task", "workspace_id", "task_id"),)


class Comment(Entity, Base):
    __tablename__ = "task_comments"
    task_id: Mapped[str] = mapped_column(Id)
    body: Mapped[str] = mapped_column(Text)
    __table_args__ = (Index("ix_comments_task", "workspace_id", "task_id"),)


class History(Entity, Base):
    __tablename__ = "task_history"
    task_id: Mapped[str] = mapped_column(Id)
    action: Mapped[str] = mapped_column(String(20))
    detail: Mapped[dict] = mapped_column(JSON)
    __table_args__ = (Index("ix_history_task", "workspace_id", "task_id"),)


# —— 同步日志 ——


class ChangeLog(Base):
    __tablename__ = "change_logs"
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), primary_key=True)
    seq: Mapped[int] = mapped_column(Integer, primary_key=True)  # 一次提交一个序号，同序号即同一批次
    ord: Mapped[int] = mapped_column(Integer, primary_key=True)
    entity: Mapped[str] = mapped_column(String(12))
    entity_id: Mapped[str] = mapped_column(Id)
    deleted: Mapped[bool] = mapped_column(Boolean)
    data: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    created_at: Mapped[str] = mapped_column(Ts, index=True)


class Receipt(Base):
    # shortcut: 回执永久保留，覆盖任意时长的离线重放。单工作区到百万级操作再考虑归档。
    __tablename__ = "operation_receipts"
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), primary_key=True)
    operation_id: Mapped[str] = mapped_column(Id, primary_key=True)
    digest: Mapped[str] = mapped_column(Hash)
    seq: Mapped[int] = mapped_column(Integer)
    result: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(Ts)


# —— 迁移 ——


class ImportJob(Base):
    __tablename__ = "import_jobs"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), index=True)
    source_id: Mapped[str] = mapped_column(Id)  # 来源工作区 ID
    status: Mapped[str] = mapped_column(String(12))  # staging | committed | cancelled
    manifest: Mapped[dict] = mapped_column(JSON)
    report: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    created_at: Mapped[str] = mapped_column(Ts)
    updated_at: Mapped[str] = mapped_column(Ts)


class ImportChunk(Base):
    __tablename__ = "import_chunks"
    job_id: Mapped[str] = mapped_column(ForeignKey("import_jobs.id"), primary_key=True)
    n: Mapped[int] = mapped_column(Integer, primary_key=True)
    data: Mapped[object] = mapped_column(JSON)


class ImportItem(Base):
    """已导入实体在来源处的内容摘要。重导同一内容据此跳过，不把目标侧的改名误判成冲突。"""

    __tablename__ = "import_items"
    workspace_id: Mapped[str] = mapped_column(ForeignKey("workspaces.id"), primary_key=True)
    entity: Mapped[str] = mapped_column(String(12), primary_key=True)
    entity_id: Mapped[str] = mapped_column(Id, primary_key=True)
    digest: Mapped[str] = mapped_column(Hash)


class TransferGrant(Base):
    __tablename__ = "transfer_grants"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    source_origin: Mapped[str] = mapped_column(String(300))
    challenge: Mapped[str] = mapped_column(String(128))
    code_hash: Mapped[str] = mapped_column(Hash, unique=True)
    token_hash: Mapped[str | None] = mapped_column(Hash, unique=True)
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)


# —— AI 授权与审计 ——


class OAuthClient(Base):
    __tablename__ = "oauth_clients"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    redirect_uris: Mapped[list] = mapped_column(JSON)
    created_at: Mapped[str] = mapped_column(Ts)


class OAuthCode(Base):
    __tablename__ = "oauth_codes"
    code_hash: Mapped[str] = mapped_column(Hash, primary_key=True)
    client_id: Mapped[str] = mapped_column(ForeignKey("oauth_clients.id"))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    redirect_uri: Mapped[str] = mapped_column(String(500))
    challenge: Mapped[str] = mapped_column(String(128))
    resource: Mapped[str] = mapped_column(String(300))
    tools: Mapped[list] = mapped_column(JSON)
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)


class Credential(Base):
    """一条可独立吊销的 AI 授权。OAuth 授权和个人令牌共用一张表。"""

    __tablename__ = "credentials"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    kind: Mapped[str] = mapped_column(String(8))  # oauth | pat
    client_id: Mapped[str | None] = mapped_column(ForeignKey("oauth_clients.id"))
    name: Mapped[str] = mapped_column(String(120))
    tools: Mapped[list] = mapped_column(JSON)
    token_hash: Mapped[str | None] = mapped_column(Hash, unique=True)  # 仅 pat
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str | None] = mapped_column(Ts)  # 空为长期
    last_used_at: Mapped[str | None] = mapped_column(Ts)
    revoked_at: Mapped[str | None] = mapped_column(Ts)


class OAuthToken(Base):
    __tablename__ = "oauth_tokens"
    token_hash: Mapped[str] = mapped_column(Hash, primary_key=True)
    credential_id: Mapped[str] = mapped_column(ForeignKey("credentials.id"), index=True)
    kind: Mapped[str] = mapped_column(String(8))  # access | refresh
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)  # 刷新凭据轮换后置位


class PairingCode(Base):
    __tablename__ = "pairing_codes"
    id: Mapped[str] = mapped_column(Id, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    code_hash: Mapped[str] = mapped_column(Hash, unique=True)
    name: Mapped[str] = mapped_column(String(120))
    tools: Mapped[list] = mapped_column(JSON)
    days: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[str] = mapped_column(Ts)
    expires_at: Mapped[str] = mapped_column(Ts)
    used_at: Mapped[str | None] = mapped_column(Ts)
    revoked_at: Mapped[str | None] = mapped_column(Ts)


class AuditLog(Base):
    __tablename__ = "audit_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    actor_id: Mapped[str | None] = mapped_column(Id)
    actor_email: Mapped[str] = mapped_column(String(254), default="")
    action: Mapped[str] = mapped_column(String(40), index=True)
    target_id: Mapped[str] = mapped_column(String(64), default="")
    target_label: Mapped[str] = mapped_column(String(254), default="")
    before: Mapped[object] = mapped_column(JSON, nullable=True)
    after: Mapped[object] = mapped_column(JSON, nullable=True)
    created_at: Mapped[str] = mapped_column(Ts, index=True)


class McpCallLog(Base):
    __tablename__ = "mcp_call_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    credential_id: Mapped[str | None] = mapped_column(Id)
    client_name: Mapped[str] = mapped_column(String(120), default="")
    tool: Mapped[str] = mapped_column(String(40))
    result: Mapped[str] = mapped_column(String(8))  # ok | denied | error
    reason: Mapped[str] = mapped_column(String(60), default="")
    duration_ms: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[str] = mapped_column(Ts, index=True)
