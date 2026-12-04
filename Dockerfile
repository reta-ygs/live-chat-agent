FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/home/node \
    XDG_RUNTIME_DIR=/tmp/runtime

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
      pulseaudio \
      pulseaudio-utils \
      xvfb \
      fonts-noto-cjk \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --chown=node:node package.json package-lock.json* ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app/dist ./dist

USER node

EXPOSE 8080

CMD ["node", "dist/index.js"]
