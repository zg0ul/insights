# Build from the repo root: docker build -f apps/analytics/Dockerfile .
FROM node:24.21.0-alpine3.24 AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm --filter @insights/tracker build \
  && pnpm --filter @insights/analytics --prod deploy --legacy /deploy
# Optional: countries for sites that aren't behind Cloudflare. A failed
# download doesn't fail the build.
RUN sh scripts/fetch-geo.sh /deploy/country.mmdb || true

FROM node:24.21.0-alpine3.24 AS runtime
ENV NODE_ENV=production PORT=8790 GEO_DB_PATH=/app/country.mmdb
WORKDIR /app
COPY --from=build --chown=node:node /deploy ./
USER node
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8790/healthz || exit 1
CMD ["node", "src/index.ts"]
