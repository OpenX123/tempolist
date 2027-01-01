# 部署与运维

以下命令都在 `deploy/` 目录执行。

## 首次部署

安装 Docker Compose、Python 3.9 及以上版本和 [Trivy](https://github.com/aquasecurity/trivy/releases/tag/v0.77.0)。命令在部署主机上运行。选择一种数据库，使用 PostgreSQL 时先填写私有配置中的数据库密码，再取消下方环境变量行的注释。

```sh
cp .env.example .env     # 填写 PUBLIC_URL
# export COMPOSE_FILE=compose.yaml:compose.postgres.yaml
python3 security_gate.py --deploy
docker compose logs app  # 找到一次性初始化码
```

用浏览器打开 PUBLIC_URL，输入初始化码，设置管理员。数据在命名卷 `data`（SQLite）或 `pgdata`（PostgreSQL）里，重启和升级都会保留。

PostgreSQL 部署的后续命令都要带上同样两个 `-f`，可以先执行 `export COMPOSE_FILE=compose.yaml:compose.postgres.yaml`。

升级前先备份数据库和原图，再更新代码，执行 `python3 security_gate.py --deploy`。启动时自动升级表结构。请同时升级所有副本，旧服务没有后台二次验证。

`PUBLIC_URL` 和默认登录站点须是 HTTPS 根地址，不带账号、路径或参数。本机开发可用 HTTP 访问 `localhost`、`127.0.0.1` 和 `[::1]`。旧 HTTP 工作区将暂停联网，保留本地缓存和待同步内容。浏览器会隔离 HTTP 与 HTTPS 的本地数据，切换网页地址前请先备份尚未同步的内容。在安装版中，原域名升级到 HTTPS 后可重新登录原账号继续同步。首次连接陌生站点时，核对完整地址后再确认。

## 发布前依赖检查

应用和网关使用固定摘要的 Wolfi 基础镜像。构建时需要访问 Chainguard 软件源、npm、PyPI 和 Go 模块代理。网关从 Caddy 源码构建，保留原 Caddyfile、证书卷和配置卷。PostgreSQL 继续使用官方 17 Alpine 镜像的数据目录和初始化脚本，在构建时更新系统包并使用 Alpine 的 su-exec 切换数据库用户。更换镜像前先做备份，已有数据库不要重新初始化。

若旧构建缓存仍包含已修复的系统包，先在相同 Compose 配置下执行 `docker compose build --no-cache --pull` 再复检。更新固定摘要时，重新核对各架构的构建、镜像扫描和旧数据卷读写。

[检查程序](security_gate.py) 使用 Trivy，持续集成已固定 0.77.0 并核对下载摘要。发布主机也建议安装同版。运行时需能下载公开公告库。依赖清单在本地比对，检查不会自动改写锁文件或升级依赖。

- `python3 security_gate.py` 检查 pnpm、uv、Cargo 三份锁文件。桌面和 Android 发布脚本会在处理安装包前调用它。发布机应使用与安装包相同的源码和锁文件。
- `python3 security_gate.py --containers` 另检查构建基础镜像，构建应用、网关和已启用的数据库镜像，再检查当前 Compose 选中的全部本地镜像。会更新本地构建标签，不启动服务。
- `python3 security_gate.py --deploy` 在检查通过后复核镜像编号，启动时禁止重新构建或拉取镜像。直接运行原始 Compose 命令不会触发这项检查。
- HIGH 或 CRITICAL 返回非零并阻止发布，未识别任一锁文件、无法读取镜像或检查程序出错也会中止。较低等级及未定级的公告供人工核实。修复后更新对应依赖、复测并重新检查。

[工作流](../.github/workflows/dependencies.yml) 在拉取请求、推送 main 和每周一 03:23 UTC 执行，也支持手动触发。Windows 打包依赖此检查。若需要强制阻止合并，请在仓库规则中将该检查设为必需。

## 管理员首次登录和升级

完成初始化后，为每位管理员分别绑定验证器。升级到数据库版本 `0004` 后，旧会话仍可用于个人清单，进入 `/admin/` 须重新登录。无需配置邮件。

1. 在服务器上执行 `docker compose exec app python -m app.admin.mfa 管理员邮箱`。替换末尾邮箱。命令只返回新建私有文件的位置。
2. 由可信运维人员通过安全渠道将该文件内的设置密钥导入管理员的验证器，选择基于时间的动态码（TOTP、SHA-1、6 位、30 秒）。请勿将密钥写进命令、工单或日志。保留服务端文件，确保服务器和手机时间准确。
3. 打开 `/admin/`，使用邮箱、密码和动态码登录。每个动态码只能使用一次。会话最长 8 小时。修改配置、用户或授权，以及导出用户清单时，需再次输入当前密码，验证结果在当前会话内有效 5 分钟。

验证器丢失或需要更换时，在上述命令末尾添加 `--rotate`，旧验证器和现有管理会话随即失效。新晋管理员和降级后再次获授管理员角色的账号需要重新绑定。找回密码不能绕过验证器。

密钥目录由 `ADMIN_MFA_DIR` 指定，容器默认 `/data/admin-mfa`。非容器环境没有可写的 `/data` 时，默认使用服务账号的 `~/.local/share/tempolist/admin-mfa`。使用同一服务账号和配置执行命令与运行服务。目录权限为 `0700`，文件为 `0600`，多副本需共享。目录应独立于图片目录和静态资源，单独加密备份。

## 登录、限流和资源配置

本次升级会迁移到数据库版本 `0006`，增加账号安全提醒表。先备份，再一次性升级服务和网页，并关闭旧标签页。从 `0005` 之前的版本升级时管理员需要重新登录，已绑定的验证器继续有效。旧密码在下次成功登录时自动升级，个人会话不会因此失效。

- 后台凭据改用仅发送到 `/api/v2/admin` 的 HttpOnly、SameSite=Strict Cookie。HTTPS 下同时启用 Secure。代理须保留原始 `Host`（含非默认端口）、`Origin` 和 `X-Admin-Session`，并与 `PUBLIC_URL` 一致。生产环境不要开放应用容器的直连端口。
- 个人清单保留跨站和离线能力。浏览器首次读取时将旧的个人会话令牌迁移为密文，按站点和工作区绑定。密钥单独保存在同源浏览器存储，不能导出。密钥丢失时需重新登录。该保护不覆盖任务正文，站点内能执行的脚本仍可能使用登录权限。
- 登录失败和 MCP 限额通过同一数据库在各进程间共享。登录按动作统计，15 分钟内同一账号和来源最多 10 次、同一账号跨来源 50 次、同一来源共 100 次。成功后清除账号失败计数。MCP 还执行后台设置的每账号限额。超限返回 `429` 和 `Retry-After`，客户端应等待后重试。

网关按来源 IP 每分钟限制进入业务处理的请求。可在 `.env` 单独覆盖分类，如 `GATEWAY_LIMITS=auth=90,image=60`。以下为默认值。

| 分类 | 每分钟次数 | 分类 | 每分钟次数 |
|---|---:|---|---:|
| 登录与账号 `auth` | 120 | 初始化和注册 `register` | 20 |
| 邮件 `mail` | 20 | 配对 `pair` | 30 |
| 授权 `oauth` | 180 | AI 接口 `mcp` | 3600 |
| 图片上传 `image` | 120 | 导入和迁移 `import` | 600 |
| 同步 `sync` | 1800 | 事件流建连 `events` | 90 |
| 其他业务接口 `api` | 900 | | |

共享限流需要短写事务。高并发站点优先使用 PostgreSQL。若前面还有代理或 CDN，必须由可信入口重建客户端来源，避免所有用户共用同一限额。不要对可直接访问的服务设置 `FORWARDED_ALLOW_IPS=*`。

认证和 OAuth 请求正文上限为 64 KiB，MCP 和普通请求为 1 MiB，图片上传为 20 MB，批量同步和导入为 32 MB。事件流只在建连时计数。Compose 默认限制应用为 2 核、1 GiB，Caddy 为 1 核、256 MiB，PostgreSQL 为 2 核、1 GiB。配置项见 [环境示例](.env.example)。每个应用进程最多同时执行两次密码计算，每次约 32 MiB。增加进程前还要为图片解码和备份留出内存。

Uvicorn 访问日志保留路径、方法和状态码，去掉查询串。Caddy 错误日志移除请求 URI 和头字段。自建代理和 CDN 也应关闭查询串、请求头和请求正文的记录。Compose 为每个服务保留最多 5 份 10 MB 日志。将 `rate_limit`、`request_rejected`、`image_quota` 以及代理拒绝、容器重启和内存耗尽事件接入已有告警系统。应用只输出日志，不主动向外部平台发送消息。

## 账号与图片

升级后在「设置 → 账号安全 → 查看提醒」核对新设备、密码、管理员权限、验证器或 AI 授权变更。站内提醒默认可用。要加发邮件，请配置 SMTP，并设置 `SECURITY_EMAIL_ENABLED=true`。仅向已验证邮箱发信，失败时记录 `security_mail_failed`。详见[安全提醒](../server/NOTIFICATIONS.md)。

[失效记录和日志清理](../server/RETENTION.md)默认只预览。失效记录保留 30 天，AI 调用日志和站内提醒 90 天，管理员审计 365 天。可分别调整，审计须先归档，每批删除均须明确执行。清理不会处理任务历史、同步回执或图片。

找回密码或停用账号会注销全部会话，撤销 AI 凭据、配对码、待兑换的授权码、重置码及跨站迁移授权。重新启用账号不会恢复它们。主动修改密码会退出其他设备，保留独立授权。怀疑泄露时，可在账号安全设置中选择“紧急撤销”，验证当前密码后只保留本次登录，其他设备的本地数据仍然保留。

切换账号保留登录。主动退出默认锁定本机工作区并停止该账号提醒，重新登录原账号后才能打开缓存和继续同步。勾选清除时，有未同步操作或未处理冲突会阻止清除。离线退出后若服务器未确认，可在其他设备的账号安全设置中撤销该会话。

每个工作区的图片默认限额 1 GB，达到 90% 时输出告警日志，超过配额只限制新增。未引用图片从生成回收清单起默认至少保留 30 天，无自动删除。配置、预览和到期执行方法见[图片存储说明](../server/IMAGES.md)。

## 备份与恢复

请先配置[加密备份与恢复演练](BACKUP.md)。日常运行 `./backup.sh`，另设定时任务运行 `./backup.sh check`，默认超过 36 小时未完整成功就告警。备份主机只需 age 公钥文件，私钥独立保管。可选 S3 异地副本只上传密文，并逐字节读回。加密归档的恢复步骤见[隔离恢复演练](BACKUP.md#隔离恢复演练)。

SQLite 和 PostgreSQL 共用 `.tlbackup`，包含已提交的数据库内容和各工作区原图，包括回收站和离线设备可能仍需的未引用图片。备份期间可以继续使用服务，避开回收和迁移。脚本验证清单并试恢复到临时 SQLite 库和图片目录。请为容器的 `/data` 和备份目录预留足够空间，同时容纳归档、临时数据库和原图。

**只有退出码为 0 且输出“备份成功”才算完成。** 启用保护后完整归档为 `.tlbackup.age`。若原图缺失、损坏或存储不可用，保留已有归档并尝试保存 `.db-only.tldb.age` 应急库，脚本报错退出。成功后清理当前格式超过 30 天的完整归档，旧格式和应急库另行管理。

未配置加密的旧部署仍在本机生成明文归档。归档含口令摘要、会话记录、任务和原图。请只从可信来源恢复。文件内摘要只用于检查损坏。站点私有配置和管理员验证器密钥目录 `ADMIN_MFA_DIR`（容器默认 `/data/admin-mfa`）须独立保管，不放入数据库和原图备份包。密钥丢失时，在服务器终端运行 `python -m app.admin.mfa 管理员邮箱 --rotate` 重新绑定。

**恢复前停止写入，准备独立空库和空图片目录或专用空桶。** 下例恢复到新 SQLite 库和本地新目录。替换输入文件名，保留旧库和旧图作为回退点。

```sh
docker compose stop caddy app
docker compose run --rm -T --entrypoint sh app -c 'set -Ce; umask 077; cat > /data/restore.tlbackup' < backup.tlbackup
docker compose run --rm -e TMPDIR=/data --entrypoint python app -m app.ops restore-full /data/restore.tlbackup \
  --db sqlite+aiosqlite:////data/restored.db --image-dir /data/restored-images
```

- PostgreSQL 恢复时，通过私有环境配置将 `DATABASE_URL` 指向目标空库，省略 `--db`。请勿将含密码的连接地址写入命令行。
- 恢复到 S3 时，将 `--image-dir /data/restored-images` 换为 `--image-s3-bucket <专用空桶名>`。需要列桶、读取、条件写入权限，服务商须支持 `If-None-Match: *`。每个原件写入后会读回校验。中途失败会回滚数据库业务写入，可能留下独立目录或部分新对象，排查后换新的空目标重试。
- 成功后将 `.env` 中的 `DATABASE_URL` 和 Compose 覆盖配置中 `app.environment` 的 `IMAGE_DIR` 或 `IMAGE_S3_BUCKET` 一同切换。使用本地目录时清空桶名。先运行 `docker compose up -d app`，核对实例、账号、任务和原图，再启动 `caddy`，移走容器中的恢复副本。定期在隔离环境演练一次恢复。
- 旧命令 `python -m app.ops backup <新文件.tldb>` 和 `python -m app.ops restore <备份.tldb>` 仅处理数据库，仍可用于旧版和应急库。恢复这些文件前须另行准备对应的原图目录或桶，参见[图片存储说明](../server/IMAGES.md)。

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

需要 Python 3.12、uv、Node 24、pnpm 和 Trivy。在仓库根目录先检查锁文件，检查成功后再构建。

```sh
set -e
python3 deploy/security_gate.py
pnpm install --frozen-lockfile && pnpm build
cd server && uv sync --frozen --no-dev
export DATABASE_URL=sqlite+aiosqlite:////var/lib/tempolist/tempolist.db PUBLIC_URL=https://todo.example.com HOST=127.0.0.1
PATH="$PWD/.venv/bin:$PATH" sh ../deploy/entrypoint.sh
```

前面放一个 HTTPS 反向代理，关闭 `/api/v2/events` 的响应缓冲，并设置 `FORWARDED_ALLOW_IPS` 为代理地址。完成初始化后，在 `server/` 目录使用相同的服务账号和环境执行 `.venv/bin/python -m app.admin.mfa 管理员邮箱`，[绑定验证器](#管理员首次登录和升级)。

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
