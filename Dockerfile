# AgentFlow AI production image: API serves the built web app statically.
FROM oven/bun:1.4.4-alpine AS builder
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.4.4-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=4000 HOME=/home/bun
COPY --chown=bun:bun package.json bun.lock ./
COPY --chown=bun:bun apps/api/package.json apps/api/package.json
COPY --chown=bun:bun packages/ai/package.json packages/ai/package.json
COPY --chown=bun:bun packages/shared/package.json packages/shared/package.json
COPY --chown=bun:bun apps/web/package.json apps/web/package.json
RUN bun install --frozen-lockfile --production
COPY --from=builder --chown=bun:bun /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=bun:bun /app/apps/web/dist ./apps/web/dist
USER bun
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["bun", "-e", "fetch(`http://localhost:${process.env.PORT || 4000}/health`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["bun", "apps/api/dist/server.js"]
