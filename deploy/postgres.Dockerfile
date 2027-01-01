# 保留 PostgreSQL 17 官方镜像的入口、用户、区域设置和数据目录。
FROM postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
# 官方入口只用 gosu 切换到 postgres 用户，改用 Alpine 维护的 su-exec。
RUN apk upgrade --no-cache && apk add --no-cache su-exec \
    && sed -i 's/exec gosu postgres /exec su-exec postgres /' /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-ensure-initdb.sh \
    && ! grep -w gosu /usr/local/bin/docker-*.sh \
    && rm /usr/local/bin/gosu \
    && su-exec postgres postgres --version
