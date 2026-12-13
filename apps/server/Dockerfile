# Niuma Bot API / Worker（同一个镜像，启动命令不同）。构建上下文：仓库根目录
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN npm ci --workspace @openbot/server --include-workspace-root=false
COPY packages/contracts packages/contracts
COPY apps/server apps/server
RUN cd apps/server && npx tsc -p tsconfig.json

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN npm ci --workspace @openbot/server --include-workspace-root=false --omit=dev && mkdir -p apps/server/node_modules && npm cache clean --force

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY apps/server/package.json ./apps/server/
COPY apps/server/drizzle ./apps/server/drizzle
COPY apps/server/agent-bridge ./apps/server/agent-bridge
COPY apps/server/assets ./apps/server/assets
COPY sandbox/daemon.mjs ./sandbox/daemon.mjs
RUN mkdir -p /app/data
WORKDIR /app/apps/server
EXPOSE 4000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/api.js"]
