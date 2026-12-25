# 时序清单 · Python、React 与双数据库验证工程

请在单机测试环境中运行。工程包含带中文界面的任务页和 API，提供新增、修改标题、勾选、按状态筛选、SSE 变更通知和断线补拉。项目采用一个测试工作区、单个服务进程，未接入账号验证和多租户权限。请只绑定本机回环地址，勿映射到公网或使用真实业务库。

本工程用来验证架构。正式版的 OAuth、MCP、管理后台、日历、离线写队列及三端客户端另行验收。离线原型与本工程各自独立。正式库的表与本验证库不通用。

## 一、本机快速启动

已包含 React 构建产物，直接运行无需 Node.js。使用 Python 3.12，在解压后含 alembic.ini 的目录运行。推荐使用独立虚拟环境。

macOS 或 Linux

    python3 -m venv .venv
    source .venv/bin/activate
    python -m pip install -r requirements.txt
    python -m alembic upgrade head
    python -m uvicorn server.main:app --host 127.0.0.1 --port 8765

Windows PowerShell

    py -3.12 -m venv .venv
    .\.venv\Scripts\python.exe -m pip install -r requirements.txt
    .\.venv\Scripts\python.exe -m alembic upgrade head
    .\.venv\Scripts\python.exe -m uvicorn server.main:app --host 127.0.0.1 --port 8765

在两个标签页中打开 http://127.0.0.1:8765 。在其中一个新增任务，另一页应自动出现。在另一页点击标题修改或勾选。两个标签同时编辑同一任务时，较旧的修改不会静默覆盖较新的内容。

## 二、选择数据库

默认值为 sqlite+aiosqlite:///./shixu-lab.db，数据库文件位于当前目录。改用 PostgreSQL 时先准备一个专用空库和有表结构迁移权限的测试账号。设置 DATABASE_URL 后依次执行上面的迁移和启动命令，确保二者使用同一个变量。连接串内特殊字符按 URL 规则编码，凭据不要提交到仓库。

    export DATABASE_URL='postgresql+psycopg://USER:PASSWORD@127.0.0.1:5432/shixu_lab'

PowerShell 设置方式

    $env:DATABASE_URL='postgresql+psycopg://USER:PASSWORD@127.0.0.1:5432/shixu_lab'

修改配置只会连接另一数据库。迁移命令创建或升级表结构，已有记录不会自动跟过去。两个后端都只运行一个 Uvicorn 进程，SSE 通知使用进程内事件。一次读写按独立事务执行。正式版扩容策略见技术文档。

## 三、验证库数据搬迁

只支持此工程 001 结构的冷复制。先停止服务，关闭其他写入入口，保存源库备份，目标库须为空且与源库不同。下列为从当前目录 SQLite 复制至 PostgreSQL 的步骤。

    export DATABASE_URL='postgresql+psycopg://USER:PASSWORD@127.0.0.1:5432/shixu_lab'
    python -m alembic upgrade head
    export TARGET_DATABASE_URL="$DATABASE_URL"
    export DATABASE_URL='sqlite+aiosqlite:///./shixu-lab.db'
    python -m server.copy_lab

脚本逐项比对任务和操作回执，并核对同步游标。目标库已有数据会拒绝写入。成功后将 DATABASE_URL 指向目标库，重启并重新加载客户端。反向迁移时交换两个地址，SQLite 目标文件用新的空库，先对目标执行表结构迁移。脚本按小规模测试库设计，会在内存中比对完整记录。

## 四、复测和开发

- 验证接口时请使用独立的测试库。脚本会新增 17 条测试任务，请勿在有实际数据的环境运行。
- macOS 或 Linux 在虚拟环境中执行 `sh verify.sh`。它会迁移当前测试库并临时启动服务，需空闲端口 8765。Windows 可在已启动服务后另开终端，用同一个 Python 环境执行 `python tests/contract.py`。
- 修改网页后在 web 目录使用 Node.js 24 执行 `npm ci` 和 `npm run build`。开发时可另开终端执行 `npm run dev`，Vite 将 /api 转发到 127.0.0.1:8765。重新构建后重启 Python 服务。
- 核心文件为 server/main.py、server/database.py、server/migrations、server/copy_lab.py、web/src/store.ts、web/src/main.tsx 和 tests/contract.py。

## 五、验证记录

本次在 Linux 的 Python 3.12.16、FastAPI 0.141.1、SQLAlchemy 2.0.59 和 PostgreSQL 16.2 上运行。数据库连接使用 aiosqlite 与 Psycopg 3。React 19.3.1 经过 TypeScript 检查和 Vite 生产构建，首屏 JS 经 gzip 压缩约 72.74 kB。

- 两库通过同一套 HTTP 契约检查，覆盖事件流、并发重复创建、版本冲突、断线补拉、游标检查及 16 项并发写入。
- SQLite → PostgreSQL → 新 SQLite 已验证，17 条任务、19 条回执、游标 19 一致。再次复制到非空库时按预期中止。
- 两个模拟 DOM 使用 React 生产构建、真实 HTTP 和 SSE 运行新增、标题修改、勾选交互。该项不等同于真机性能验证。

