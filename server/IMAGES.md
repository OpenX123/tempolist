# 任务图片存储

升级时先备份数据库和图片，在服务端运行 `uv sync --frozen` 和 `uv run alembic upgrade head`。官方容器启动时执行数据库迁移。版本 0002 给现有任务增加空的图片引用数组。旧版整库备份恢复时只升级临时副本。

## 本机磁盘

不设置 `IMAGE_S3_BUCKET` 时使用磁盘。可用 `IMAGE_DIR` 指向应用账号可读写、位于静态资源目录以外的私有持久化目录。默认优先选择可写的 `/data/images`（官方容器的数据卷），否则使用 `~/.local/share/tempolist/images`。多副本须共用同一目录或同一私有桶。文件以 `工作区 ID/图片 SHA-256` 命名，不保留原文件名。

## S3 兼容对象存储

在启动进程的环境中设置下列变量。使用 Compose 时可在 `deploy/compose.override.yaml` 中给 `app` 服务添加配置，例如：

```yaml
services:
  app:
    environment:
      IMAGE_S3_BUCKET: tempolist-images
      AWS_DEFAULT_REGION: us-east-1
      AWS_ENDPOINT_URL_S3: https://s3.example.com
```

替换为私有桶名、实际区域和服务商的 S3 兼容端点。Amazon S3 可省略端点。服务端使用 boto3 的凭据链，优先采用实例角色或工作负载身份。也可通过部署系统的密钥管理注入 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` 和临时凭据需要的 `AWS_SESSION_TOKEN`。不要把密钥放入仓库、客户端、公开地址或日志。

桶需支持写入后立即列出新对象，关闭公开读取，应用只需专属桶的 `s3:ListBucket`、`s3:GetObject` 和 `s3:PutObject` 权限。回收执行账号另需 `s3:DeleteObject`。若对象不存在时服务商仅返回拒绝访问，接口会统一提示存储暂不可用。

重启服务后通过 `GET /api/v2/capabilities` 的 `image_storage` 确认是 `local` 或 `s3`，再用已登录账号实际上传并从另一台设备读取。切换存储前暂停写入、按相同相对路径复制文件、校验摘要并保留原存储。不会自动搬迁或在失败时回退到其他存储。

## 接口与备份

- 仅允许普通登录会话的 Bearer 令牌。对象键的工作区部分由服务端从会话取得，客户端不接触存储凭据或签名地址。
- `POST /api/v2/images` 直接发送图片原始字节，使用对应的 Content-Type。支持 JPEG、PNG、WebP、GIF、HEIC 和 HEIF，单张最多 20,000,000 字节、5000 万像素，服务端读取正文的时限为 120 秒。反向代理的正文限制需至少允许 20 MB，同时建议配置上传超时、请求速率和存储容量告警。
- 成功返回 `{id, size, type}`。id 是原始字节的 SHA-256 小写十六进制摘要，size 为字节数，type 为 MIME 类型。任务的 `images` 有序数组保存这些引用，最多 30 项，合计不超过 200,000,000 字节。空数组与旧版无此字段时的个人备份摘要一致。
- `GET /api/v2/images/{id}` 返回原始文件，保留原有元数据，包括可能存在的位置等 EXIF 信息。图片显示依赖客户端解码能力。404 表示当前工作区找不到对象，413 表示超限，415 表示格式无效，503 表示存储异常。
- `deploy/backup.sh` 和 `python -m app.ops backup-full` 包含并校验原图。仅用 `.tldb` 数据库备份时仍需另备原图。完整恢复见[部署说明](../deploy/README.md)。跨账号或站点迁移时需在目标工作区重新上传原图，仅导入任务引用无法恢复图片文件。

## 配额与容量告警

每工作区的 `IMAGE_QUOTA_BYTES` 默认为 1,000,000,000 字节。上传时按工作区枚举已有原件，包括旧版存量、回收站和未回收的无引用图片。相同摘要只计一份。超过上限的新增上传返回 409 `image_quota`，已有图片仍可读取或原样补传。无法确认存量时拒绝新增。占用达到 90% 或出现超额拒绝时，服务端分别输出 `image_quota warning`、`image_quota exceeded`，可用日志系统告警。

配额只计当前对象。部署方另需监控总磁盘、临时空间和桶账单，开启对象版本控制时设置旧版本生命周期。所有服务实例须共用同一个数据库和图片存储，不可绕开服务直接写入图片目录或桶。

## 回收无引用原图

任务里移除图片只删除引用。回收默认只预览，首次生成清单后至少保留 `IMAGE_RETENTION_DAYS` 天，默认 30 天。配额和保留天数均需配置正整数。没有定时自动删除。

在 `deploy/` 下运行以下命令。每次用不同的清单名，清单仅供运维保管，不要修改。

```sh
docker compose exec app python -m app.image_gc
docker compose exec app python -m app.image_gc --plan /data/images-20270101.json
```

确认保留期已过、离线设备已同步、完整备份已验收后，由运维在低峰期明确执行以下命令。与备份、迁移、恢复错开运行。恢复或切换存储后重新生成清单。

```sh
docker compose exec app python -m app.image_gc --apply /data/images-20270101.json
```

工具逐工作区复核，保留当前任务、回收站、历史、尚存同步增量和导入暂存区引用的原图。只处理原清单内大小及最后写入时间都未变化的图片。清单过新、站点或存储不符时拒绝执行。若期间的增量已经清除、数据库序号回退或存储未提供修改时间，会跳过无法确认的项。报错可能发生在部分工作区已完成回收后，排除故障后可用原清单重试。输出 `candidates`、`bytes`、`deleted` 分别为匹配数量、总字节数和实际删除数量。
