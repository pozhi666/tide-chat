# syntax=docker/dockerfile:1
# Tide 聊天室：多阶段构建。第一阶段装依赖，第二阶段只带运行时需要的文件。

FROM node:24-slim AS deps
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
COPY package.json package-lock.json ./
COPY vendor ./vendor
# 优先走 npm；网络不通时用仓库自带的 ws 离线副本，保证镜像一定能构建
RUN npm install --omit=dev --no-audit --no-fund \
    || (mkdir -p node_modules && rm -rf node_modules/ws && cp -r vendor/ws node_modules/ws)

FROM node:24-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    DB_PATH=/data/tide.db \
    UPLOAD_DIR=/data/uploads \
    PUBLIC_URL=http://localhost:3000
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public
COPY start.sh README.md ./
COPY scripts/admin-handoff.js scripts/ops-smoke.js ./scripts/

RUN mkdir -p /data/uploads && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
