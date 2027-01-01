"""站点配置键值。读取总带默认值，写入走 set_site。"""
from sqlalchemy import select

from ..models import SiteSetting

TOOLS_READ = ["list_task_lists", "list_tasks", "get_task", "calendar_tasks", "task_stats"]
TOOLS_WRITE = ["create_task", "update_task", "batch_update", "complete_task", "reopen_task",
               "trash_task", "restore_task", "save_list", "save_tag"]

DEFAULTS = {
    "instance_id": None,
    "setup_code_hash": None,
    "setup_done": False,
    "login_origin": "",
    "site_name": "时序清单",
    "registration": "invite",  # closed | invite | open
    "default_role": "standard",
    "mcp_enabled": True,
    "access_token_ttl": 3600,  # 900 | 3600 | 86400
    "rate_limit": 120,  # 每用户每分钟
    "allowed_tools": TOOLS_READ + TOOLS_WRITE,
}


async def get_site(s) -> dict:
    rows = (await s.execute(select(SiteSetting))).scalars()
    return DEFAULTS | {r.key: r.value for r in rows}


async def set_site(s, **values):
    for key, value in values.items():
        assert key in DEFAULTS, key
        row = await s.get(SiteSetting, key)
        if row:
            row.value = value
        else:
            s.add(SiteSetting(key=key, value=value))
    await s.flush()
