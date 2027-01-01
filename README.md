# 时序清单

本地优先的任务清单。不注册就能用，需要多设备同步时再连接自己部署的服务器。

[官网下载](https://todo.hk.artai.top/download/) · [Android APK 直链](https://todo.hk.artai.top/download/tempolist.apk) · [版本与 SHA-256](https://todo.hk.artai.top/download/latest.json)

[Windows x64 测试版](https://todo.hk.artai.top/download/tempolist-windows-x64.exe) · [Mac Apple 芯片](https://todo.hk.artai.top/download/tempolist-macos-aarch64.dmg) · [Mac Intel](https://todo.hk.artai.top/download/tempolist-macos-x64.dmg) · [桌面版 SHA-256](https://todo.hk.artai.top/download/desktop.json)

桌面版支持 Windows 10/11 x64、macOS 12 及以上。Windows 安装包未签名，Mac 安装包使用临时签名，未经 Apple 公证。详见[客户端说明](apps/client/README.md)。

Android 7.0 及以上，支持 ARM64。安装后打开一次应用，长按桌面空白处即可添加任务列表、四象限、今日待办或快捷添加。0.1.0 用户请从官网手动覆盖安装一次。从 0.1.1 起，三个平台都会自动检查更新，也能在设置里手动检查，确认后下载安装。

## 部署

准备 Docker Compose、Python 3.9 及以上版本、[Trivy](deploy/README.md#发布前依赖检查) 和一个域名。

```sh
cd deploy
cp .env.example .env   # 填写 PUBLIC_URL
python3 security_gate.py --deploy
docker compose logs app   # 取得初始化码，打开网站完成设置
```

新建和升级后的管理员都需要先在服务器上[绑定验证器](deploy/README.md#管理员首次登录和升级)，才能进入 `/admin/`。普通清单登录不受影响。公网部署请使用 HTTPS。使用 PostgreSQL、备份恢复、更换数据库与回退，见 [部署与运维](deploy/README.md)。

## 开发

需要 Node 24、pnpm、Python 3.12 和 uv。

```sh
pnpm install
cd server && uv sync && export DATABASE_URL=sqlite+aiosqlite:///./dev.db PUBLIC_URL=http://127.0.0.1:5173
uv run python -m alembic upgrade head
uv run uvicorn app.main:create_app --factory --reload   # 接口在 8000 端口
pnpm dev                                                # 另开终端，在仓库根目录执行，打开 http://127.0.0.1:5173
```

| 命令 | 作用 |
| --- | --- |
| `pnpm test`、`pnpm typecheck` | 前端测试与类型检查，部分用例会启动真实服务端 |
| `pnpm test:native` | 用同一批存储和同步用例检验安装版的 Rust 核心，需要 Rust 工具链 |
| `cd server && uv run pytest` | 服务端测试，在 SQLite 和 PostgreSQL 各跑一遍。PostgreSQL 地址取 `TEST_PG_URL` |
| `pnpm build` | 构建用户端和管理后台，由服务端一并提供 |

代码约定见[开发约定与接口契约](docs/03-技术方案/开发约定与接口契约.md)，产品行为见[功能规范](docs/04-功能规范/README.md)。

## 许可证

[MIT](LICENSE) © 2026 OpenX
