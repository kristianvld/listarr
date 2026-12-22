FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS base
USER root
RUN apk upgrade --no-cache
WORKDIR /app

FROM base AS build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY src ./src
RUN bun run build:css

FROM base AS runtime
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY --from=build /app/src ./src
COPY tsconfig.json ./
RUN chmod -R a+rX /app/src /app/tsconfig.json && mkdir -p /app/data && chown bun:bun /app/data
ENV DATA_DIR=/app/data
EXPOSE 3000
USER bun
CMD ["bun", "run", "src/index.ts"]
