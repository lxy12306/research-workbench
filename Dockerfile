FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends g++ make python3 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm_config_nodedir=/usr/local npm ci --omit=dev && node -e "require('node-pty')"

FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      openssh-client fontconfig fonts-dejavu-core fonts-wqy-microhei \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown node:node /data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY *.mjs ./
COPY src ./src
COPY public ./public
USER node
ENV YANLU_HOSTED=1 YANLU_BIND=0.0.0.0 YANLU_PORT=8765 YANLU_DATA_DIR=/data YANLU_BROWSER=0
EXPOSE 8765
VOLUME ["/data"]
CMD ["node", "server.mjs"]
