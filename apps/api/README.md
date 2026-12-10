# @agentflow/api

Express + TypeScript API. Dev: `bun --watch src/index.ts` (from this folder,
or `bun run dev` at the repo root). Production build: esbuild bundles
`src/index.ts` + `@agentflow/*` workspace packages to `dist/server.js`
(npm deps external, resolved from `node_modules`); start with
`node dist/server.js`. Listens on `PORT` (default 4000).

Environment (see root `.env.example`): `MONGODB_URI`, `REDIS_URL`,
`JWT_SECRET` / `JWT_REFRESH_SECRET` (>= 32 chars, required in production),
`CORS_ALLOWED_ORIGINS`, optional `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` /
`GOOGLE_API_KEY` (+ `*_MODEL` overrides), `LOG_LEVEL`, and `WEB_DIST_DIR`
(optional override for the built web app directory; default `apps/web/dist`,
served with SPA fallback in production when present).

Routes: `GET /health`, `GET /readiness`, `POST /api/v1/auth/register|login|refresh|logout`,
`GET /api/v1/me`, `POST|GET /api/v1/organizations`, `GET|PATCH /api/v1/organizations/:id`,
`GET /api/v1/organizations/:id/members`, `GET /api/v1/providers` (configured
provider names only — no AI endpoints yet in Phase 1).
