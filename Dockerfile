FROM oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY . .

ARG MCP_BUILD_SHA=dev
ENV NODE_ENV=production \
    MCP_HOST=0.0.0.0 \
    MCP_BUILD_SHA=$MCP_BUILD_SHA
EXPOSE 3002
USER bun

CMD ["bun", "run", "src/http-server.ts"]
