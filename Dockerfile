# syntax=docker/dockerfile:1
FROM node:24-slim AS builder
WORKDIR /app

# better-sqlite3 falls back to compiling itself when no prebuilt binary fits.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY app/server/package.json server/
RUN cd server && npm install --no-audit --no-fund --no-package-lock --omit=dev

COPY app/client/package.json client/
RUN cd client && npm install --no-audit --no-fund --no-package-lock
COPY app/client/ client/
# vite.config.ts reads ../../package.json, which is /package.json in here.
COPY package.json /package.json
RUN cd client && npm run build

FROM node:24-slim
LABEL org.opencontainers.image.source="https://github.com/bash-365/observe-ai" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY --from=builder /app/server/node_modules server/node_modules
COPY --from=builder /app/client/dist client/dist
COPY app/server/src server/src
COPY collectors collectors
COPY hooks/scripts/lib/proof.mjs hooks/scripts/lib/
COPY app/server/tsconfig.json app/server/package.json server/
COPY VERSION CHANGELOG.md LICENSE NOTICE ./

ENV NODE_ENV=production \
    OBSERVE_AI_RUNTIME=docker \
    OBSERVE_AI_BIND_HOST=0.0.0.0 \
    OBSERVE_AI_SERVER_PORT=4990 \
    OBSERVE_AI_DATA_DIR=/data \
    OBSERVE_AI_CLIENT_DIST_PATH=/app/client/dist

# A new named volume takes its owner from the directory it is mounted on. The
# last two are used by the compose stack.
RUN install -d -o node -g node -m 0700 /data \
  && install -d -o node -g node /tokens /state
VOLUME /data
USER node
EXPOSE 4990

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.OBSERVE_AI_SERVER_PORT}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

WORKDIR /app/server
# node is process 1, so a stop signal reaches the server and it closes its stores.
CMD ["node", "--import", "tsx", "src/index.ts"]
