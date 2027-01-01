# 加密备份与恢复演练

以下命令在 `deploy/` 目录执行。沿用[部署说明](README.md#备份与恢复)中的 Compose 选择、容量预留和停写恢复流程。备份与回收、迁移、恢复错开运行。仅从受信任的来源恢复。

## 日常备份

在独立的恢复主机上安装 [age](https://github.com/FiloSottile/age)，用新路径生成身份文件和收件人文件。下例中的目录须提前建好并仅允许运维账号访问。

```sh
set -eu
umask 077
age-keygen -o /secure/offline/identity.txt 2>/dev/null
age-keygen -y -o /secure/offline/recipients.txt /secure/offline/identity.txt
```

私钥文件离线保管，并另存一份独立的加密副本。**只将公钥文件** `recipients.txt` 安全复制到备份主机，核对文件后限制写权限。备份主机也需安装可识别该公钥的 age。私钥丢失将无法解密。轮换后保留旧私钥直到对应归档不再需要。管理员验证器密钥目录、站点配置仍须单独加密备份。

在主机定时任务的私有环境中设置变量。脚本不读取 Compose 的 `.env`。使用 PostgreSQL 时同样需要设置 `COMPOSE_FILE`。可将下列内容放入仅允许任务账号读写的环境文件。

```sh
export BACKUP_DIR=/var/backups/tempolist
export BACKUP_AGE_RECIPIENTS=/etc/tempolist/recipients.txt
export BACKUP_MAX_AGE_HOURS=36
# 启用异地副本时再设置
# export BACKUP_S3_URI=s3://example-backups/tempolist
```

`./backup.sh` 先在容器私有临时目录检查快照并试恢复，再把数据流交给主机上的 age。启用加密后，主机备份目录只发布 `.tlbackup.age` 或应急 `.db-only.tldb.age`。完整备份失败时应急库仍会尝试加密、上传，脚本返回非零，不更新成功时间。应急库不含原图。

- 未启用保护的旧目录保留原明文模式。空的保护变量会报错，可选变量不用时不要导出。启用保护后目录中的 `.require-age` 和 `.require-s3` 分别防止参数意外丢失时回退到明文和仅本机保存。将目录和状态文件视为同一整体。配置改变时先在新目录完成备份、验收后切换，保留旧目录。
- 按需安装 AWS CLI v2 并设置 `BACKUP_S3_URI`。使用独立的私有桶、主机角色或私有凭据配置，限定该前缀的写入、读取和分片上传所需权限。仅上传密文，同名对象读回后逐字节核对。上传或读回失败将保留本机副本、返回非零并停止轮换。读回会产生完整下载流量。建议异地桶开启版本控制或对象锁，独立设置生命周期。
- 仅在完整成功后清理本机当前格式超过 30 天的完整归档。旧明文不会因切换加密被自动删除，旧明文和应急副本需独立保管和轮换。密文保护静态归档，快照和演练过程仍需可信的临时磁盘及足够空间。

## 监控

分别调度备份和 `./backup.sh check`。后者只检查上次成功记录、保留的本机文件、保护模式与异地目标是否匹配，不访问云端。默认超过 36 小时即告警，可设置 1 到 8760 的整数小时。每次成功写入 `.last-success`，首次运行前检查也会报错。

示例适用于 `/etc/cron.d/`，假设环境文件已按上节设置，命令路径均可用。请把任务的非零退出、标准错误中的 `backup_failed`、`backup_stale`、`backup_drill_failed` 和主机离线事件接入现有监控。脚本不会自行发送邮件或调用外部告警服务。

```text
PATH=/usr/local/bin:/usr/bin:/bin
40 3 * * * root cd /opt/tempolist/deploy && . /etc/tempolist/backup.env && ./backup.sh
10 * * * * root cd /opt/tempolist/deploy && . /etc/tempolist/backup.env && ./backup.sh check
```

## 隔离恢复演练

建议每月从异地取回一份完整归档，在装有对应版本应用、已启动隔离 Compose 的恢复主机演练。切勿将私钥放到日常备份主机上。下例替换归档文件名，准备私有、空白的工作目录。下载失败时不要继续。

```sh
set -eu
umask 077
export TMPDIR=/secure/drill
export BACKUP_AGE_IDENTITY=/secure/offline/identity.txt
aws s3 cp s3://example-backups/tempolist/归档名.tlbackup.age "$TMPDIR/check.tlbackup.age" --only-show-errors
./backup.sh drill "$TMPDIR/check.tlbackup.age"
```

演练先在私有临时目录完整解密，通过后在容器临时目录恢复到新 SQLite 库和本地图片目录。脚本退出时清理临时副本，不切换线上连接，不写原图桶，不更新备份成功时间。成功日志为 `backup_drill_ok kind=full`。也可传入旧 `.tlbackup`、`.tldb` 和加密的 `.tldb.age`。仅数据库演练返回 `kind=database`，仍需另行核验原图。记录归档时间、恢复时长和结果。定期按实际部署类型在空库、独立图片存储上验证账号登录、任务及图片可用性。

正式恢复前，先在隔离环境用以下命令解密到新路径。文件名须与实际归档类型一致。命令成功后按照[原恢复流程](README.md#备份与恢复)处理明文，恢复结束后按本地保管要求清理临时明文。

```sh
set -Ceu
umask 077
age -d -i "$BACKUP_AGE_IDENTITY" "$TMPDIR/check.tlbackup.age" > "$TMPDIR/restore.tlbackup"
```
