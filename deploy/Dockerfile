FROM node:22-bookworm-slim AS frontend
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY config config
COPY public public
COPY shared shared
COPY src src
COPY index.html tsconfig.json ./
RUN VITE_LEADPILOT_API=/api npm run build

FROM caddy:2-alpine AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=frontend /app/dist /srv

FROM node:22-bookworm-slim AS api
WORKDIR /app
COPY package.json ./
COPY shared shared
COPY server server
COPY scripts/storage-backup.mjs scripts/storage-backup.mjs
RUN mkdir -p data && chown node:node data
USER node
CMD ["node", "server/index.mjs"]
