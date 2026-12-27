# 部署与运维

以下命令都在 `deploy/` 目录执行。

## 首次部署

```sh
cp .env.example .env     # 填写 PUBLIC_URL
docker compose up -d --build                                                  # 默认 SQLite
docker compose -f compose.yaml -f compose.postgres.yaml up -d --build         # 或 PostgreSQL，先填 POSTGRES_PASSWORD
docker compose logs app  # 找到一次性初始化码
```

用浏览器打开 PUBLIC_URL，输入初始化码，设置管理员。数据在命名卷 `data`（SQLite）或 `pgdata`（PostgreSQL）里，重启和升级都会保留。

PostgreSQL 部署的后续命令都要带上同样两个 `-f`，可以先执行 `export COMPOSE_FILE=compose.yaml:compose.postgres.yaml`。

升级：先备份，再更新代码，执行 `docker compose up -d --build`。启动时自动升级表结构。

## 备份与恢复

```sh
docker compose exec app python -m app.ops backup /data/backup-20261225.tldb
docker compose cp app:/data/backup-20261225.tldb ./
docker compose exec app rm /data/backup-20261225.tldb
```

备份时服务可以继续运行，得到的是备份开始时已提交的完整内容，SQLite 尚在 WAL 中的部分也在内。不要用复制 `.db` 文件代替。备份含口令摘要和全部任务，按密码同等保管，并放到另一台机器。

`backup.sh` 把上面几步合在一起：导出后先试恢复到临时库，成功才保存，并清理 30 天前的旧文件。每天运行时写入 `/etc/cron.d/tempolist-backup`：

```
PATH=/usr/local/bin:/usr/bin:/bin
40 3 * * * root BACKUP_DIR=/var/backups/tempolist /opt/tempolist/deploy/backup.sh >> /var/log/tempolist-backup.log 2>&1
```

它只写到本机，另外安排一台机器定期取走。

两种数据库的备份格式相同，可以互相恢复，但只能恢复到空库：

```sh
docker compose stop app
docker compose run --rm -T --entrypoint sh app -c 'umask 077; cat > /data/restore.tldb' < backup-20261225.tldb
docker compose run --rm --entrypoint python app -m app.ops restore /data/restore.tldb --db sqlite+aiosqlite:////data/restored.db
```

确认后在 `.env` 设置 `DATABASE_URL=sqlite+aiosqlite:////data/restored.db`，再 `docker compose up -d`，并删除 `/data/restore.tldb`。定期在另一台机器上演练一次恢复。

## 更换数据库

只改连接地址不会搬数据，空库会让所有设备以为内容没了。按下面的顺序做，两个方向相同。

本仓库配置下的地址是 `sqlite+aiosqlite:////data/tempolist.db` 和 `postgresql://tempolist:<密码>@postgres:5432/tempolist`。`.env` 里的 `DATABASE_URL` 优先于这两个默认值。

1. 备份。换到 PostgreSQL 时，先填 `POSTGRES_PASSWORD`、设好上面的 `COMPOSE_FILE`，再执行 `docker compose up -d postgres`。
2. 停止写入：`docker compose stop app caddy`。
3. 复制。目标必须是空库，结构版本必须一致，否则拒绝。完成后自动逐表核对：

   ```sh
   docker compose run --rm --entrypoint python app -m app.ops copy --from <旧库地址> --to <新库地址>
   ```

   输出 `"ok": true` 才算成功。`workspaces` 里每个工作区的 `seq` 两边相同。账号、会话、AI 授权、回执、增量和设备进度都会一起搬走，用户不用重新登录，离线设备的待发内容也不会丢。
4. 修改 `DATABASE_URL`，启动 `app`，不启动 `caddy`，用 `docker compose exec app python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/api/v2/capabilities').read())"` 确认站点名称和 `instance_id` 与原来一致。
5. 启动 `caddy`，开放访问。旧库保留到确认无误，不要再写入。

## 换库后回退

先判断新库有没有收到过写入。开放访问之后就按有写入处理。

**新库还没有写入**：停止 `app`，把 `DATABASE_URL` 改回旧库，启动。

**新库已有写入**：不能直接切回旧库，那会丢掉切换后的内容，而且旧库的序号落后，设备会报告游标无效。应当反向复制到另一个空库：

1. 停止写入：`docker compose stop app caddy`，备份新库。
2. 用 `copy --from <新库地址> --to <另一个空库>`，不要指向旧库，旧库非空会被拒绝。SQLite 换个文件名即可，PostgreSQL 用 `docker compose exec postgres createdb -U tempolist tempolist2` 新建。
3. 核对输出为 `"ok": true`。用 `verify --from <旧库地址> --to <另一个空库>` 可以列出切换后哪些表、哪些工作区有差异，作为补偿清单留存。
4. 把 `DATABASE_URL` 指向这个新建的库，启动。

切换期间没收到回执的客户端会重发原操作，回执已随库搬走，不会重复写入。这一流程由 `server/tests/test_ops.py::test_rollback_after_new_writes` 在两个方向上演练。

## 不用 Docker

需要 Python 3.12、uv、Node 24 和 pnpm。在仓库根目录：

```sh
pnpm install --frozen-lockfile && pnpm build
cd server && uv sync --frozen --no-dev
export DATABASE_URL=sqlite+aiosqlite:////var/lib/tempolist/tempolist.db PUBLIC_URL=https://todo.example.com HOST=127.0.0.1
PATH="$PWD/.venv/bin:$PATH" sh ../deploy/entrypoint.sh
```

前面放一个 HTTPS 反向代理，关闭 `/api/v2/events` 的响应缓冲，并设置 `FORWARDED_ALLOW_IPS` 为代理地址。

## 官网与 Android 发布

官方站点使用独立静态目录。将 [download.nginx](download.nginx) 中的规则放进 HTTPS server 块，确保 OpenResty 能通过 /www 读取主机的 /opt/1panel/www。其他部署无需这一步。

在已配置 Android SDK、JDK 和 SSH 的发布机执行以下命令，参数为正式签名的 ARM64 APK。

```sh
RELEASE_HOST=user@host ./deploy/publish-android.sh /path/to/release.apk
```

发布前递增 versionCode，并更新 versionName。脚本验证包名、签名证书和设备要求，生成官网、校验值及版本信息。服务器校验上传的 APK 后原子切换 download 软链接。旧目录保留在 releases 下，可切回。固定入口为 /download/、/download/tempolist.apk 和 /download/latest.json。客户端当前由用户手动下载安装更新。自行发行请更换签名指纹、域名、二维码及仓库链接。

## 桌面版发布

在已有 Android 下载页的服务器上使用同一个 RELEASE_HOST。安装包经校验后切换静态目录，桌面版清单位于 /download/desktop.json。Android 和桌面版分别更新时保留其他平台的文件。构建机只负责生成 Windows 安装包，用户下载走官网。

```sh
RELEASE_HOST=user@host ./deploy/publish-desktop.sh 0.1.0 /path/to/tempolist-windows-x64.exe
RELEASE_HOST=user@host ./deploy/publish-desktop.sh 0.1.0 /path/to/*_aarch64.dmg /path/to/*_x64.dmg
```

参数中的版本号须与安装包匹配。发布前检查 Windows 工作流试装结果及文件哈希，Mac 用 hdiutil verify 并核对架构。未签名或未经公证的版本须在页面注明。

## 应用内更新（从 0.1.1 开始）

0.1.0 须手动覆盖安装一次。每次发布同时修改 apps/client/package.json、src-tauri/tauri.conf.json 和 src-tauri/Cargo.toml 的版本号，刷新 Cargo.lock。使用上面的发布脚本，更新文件也由同一个香港站点提供。发布机为 Mac，需要 pnpm、Xcode 命令行工具及原有私钥。

- Windows 下载 CI 试装成功的 NSIS 产物，先与工作流日志的 SHA-256 核对。Mac 提供两份 DMG，脚本会挂载核对标识、架构和版本号，并打包 .app.tar.gz。
- [签名脚本](sign-update.sh) 根据平台分别使用 ~/.tauri/tempolist-{windows-x64,macos-aarch64,macos-x64}.key 和对应的 .key.pub。公钥必须与客户端内置文件相同。使用 tauri signer sign --app-version 将版本绑定到签名，按架构生成 tempolist-平台.json。发布目录只含公开制品、签名与元数据。
- Android 始终使用原发布证书。脚本固定签名指纹并更新 latest.json。客户端检查包名、版本、SHA-256、ABI 和安装证书，最终由系统确认。
- 将密钥、Android 签名配置和密码离线加密备份，禁止提交仓库或上传下载站。更新签名不替代 Developer ID、公证或 Authenticode。更换更新公钥前须先用旧密钥发过渡版本。
- 发布后核对官网、各平台清单、下载包版本和哈希，确认旧版可更新、新版不重复提示。回退服务器软链接只会停止推送该版本，已升级的用户需要更高版本号的修复包。
