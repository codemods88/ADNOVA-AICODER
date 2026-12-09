# AD NOVA AI CODER — production image
# Bun runs the server and the agent runtime; the web client is prebuilt.
FROM oven/bun:1.3.14 AS build

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY core/package.json core/
COPY server/package.json server/
COPY cli/package.json cli/
COPY web/package.json web/
COPY desktop/package.json desktop/
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build:web

FROM oven/bun:1.3.14 AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4310 \
    ADNOVA_DATA_DIR=/data

WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates util-linux chromium \\
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/package.json /app/bun.lock ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/core ./core
COPY --from=build /app/server ./server
COPY --from=build /app/cli ./cli
COPY --from=build /app/web ./web
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/tests ./tests
COPY --from=build /app/tsconfig.json ./

# The container runs as the unprivileged "bun" user that ships with the image.
RUN mkdir -p /data && chown -R bun:bun /data /app
USER bun

VOLUME ["/data"]
EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:'+(process.env.PORT||4310)+'/api/health'); process.exit(r.ok?0:1)"

CMD ["bun", "server/src/index.ts"]
