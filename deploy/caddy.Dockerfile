FROM cgr.dev/chainguard/wolfi-base@sha256:b21adfae7b9dbb0d111b082ad484b38ec007d86b3bdc5b67b2bdeafbeebb82d1 AS builder
RUN apk add --no-cache go-1.27
WORKDIR /src
ENV CGO_ENABLED=0
# 使用已迁移至 go-jose v4 的证书模块，同时更新压缩和网络依赖。
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go mod init tempolist.local/gateway && \
    go get github.com/caddyserver/caddy/v2/cmd/caddy@v2.11.9 github.com/smallstep/certificates@v0.31.0 && \
    go build -trimpath -o /usr/bin/caddy github.com/caddyserver/caddy/v2/cmd/caddy

FROM cgr.dev/chainguard/wolfi-base@sha256:b21adfae7b9dbb0d111b082ad484b38ec007d86b3bdc5b67b2bdeafbeebb82d1
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
ENV XDG_CONFIG_HOME=/config XDG_DATA_HOME=/data
EXPOSE 80 443 443/udp
ENTRYPOINT ["caddy"]
CMD ["run","--config","/etc/caddy/Caddyfile","--adapter","caddyfile"]
