# 在仓库根目录构建：docker build -f deploy/Dockerfile .
FROM cgr.dev/chainguard/wolfi-base@sha256:b21adfae7b9dbb0d111b082ad484b38ec007d86b3bdc5b67b2bdeafbeebb82d1 AS web
WORKDIR /srv
RUN apk add --no-cache nodejs-24
ADD --checksum=sha256:0045ff5d89d8c9f0318cf50bf96618817ec78f4a6c1213f5570a714c347f8488 https://registry.npmjs.org/pnpm/-/pnpm-12.31.0.tgz /tmp/pnpm.tgz
RUN mkdir -p /opt/pnpm && tar -xzf /tmp/pnpm.tgz --strip-components=1 -C /opt/pnpm && chmod +x /opt/pnpm/bin/pnpm.mjs && ln -s /opt/pnpm/bin/pnpm.mjs /usr/bin/pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm build

FROM cgr.dev/chainguard/wolfi-base@sha256:b21adfae7b9dbb0d111b082ad484b38ec007d86b3bdc5b67b2bdeafbeebb82d1 AS deps
WORKDIR /srv/server
RUN apk add --no-cache python-3.12 uv
COPY server/pyproject.toml server/uv.lock ./
RUN uv sync --frozen --no-dev --python /usr/bin/python3.12

FROM cgr.dev/chainguard/wolfi-base@sha256:b21adfae7b9dbb0d111b082ad484b38ec007d86b3bdc5b67b2bdeafbeebb82d1
RUN apk add --no-cache python-3.12 && adduser -D -H -u 10001 app && install -d -o app -m 700 /data
WORKDIR /srv/server
COPY --from=deps /srv/server/.venv ./.venv
COPY server/alembic.ini ./
COPY server/migrations ./migrations
COPY server/app ./app
COPY deploy/entrypoint.sh ./
COPY --from=web /srv/apps/web/dist /srv/apps/web/dist
COPY --from=web /srv/apps/admin/dist /srv/apps/admin/dist
ENV PATH=/srv/server/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 DATABASE_URL=sqlite+aiosqlite:////data/tempolist.db
USER app
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v2/capabilities', timeout=4)"]
ENTRYPOINT ["sh", "entrypoint.sh"]
