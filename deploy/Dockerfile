# 在仓库根目录构建：docker build -f deploy/Dockerfile .
FROM node:24-alpine AS web
WORKDIR /srv
RUN npm install -g pnpm@12.30.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm install --frozen-lockfile && pnpm build

FROM python:3.12-slim-bookworm AS deps
WORKDIR /srv/server
RUN pip install --no-cache-dir uv==0.13.8
COPY server/pyproject.toml server/uv.lock ./
RUN uv sync --frozen --no-dev --python /usr/local/bin/python3

FROM python:3.12-slim-bookworm
RUN useradd --uid 10001 --no-create-home app && install -d -o app -m 700 /data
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
