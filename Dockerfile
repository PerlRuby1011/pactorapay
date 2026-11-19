# ProofPay application image (app server/worker, DEMO provider, UI dev server, scripts).
# Secrets are never baked in: .env is excluded by .dockerignore; runtime data lives on a mounted volume.
FROM node:22.22.2-bookworm-slim
WORKDIR /app
ENV NODE_ENV=development PROOFPAY_DATA_DIR=/app/data/runtime
COPY package.json package-lock.json .npmrc ./
COPY app/package.json app/package.json
COPY packages/proofpay-core/package.json packages/proofpay-core/package.json
RUN npm ci --no-audit --no-fund
COPY . .
RUN mkdir -p /app/data/runtime && chown -R node:node /app/data
USER node
