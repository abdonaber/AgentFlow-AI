# @agentflow/api

Express + TypeScript API. Dev: `bun --watch src/index.ts` (from this folder,
or `bun run dev` at the repo root). Production build: esbuild bundles
`src/index.ts` + `@agentflow/*` workspace packages to `dist/server.js`
(npm deps external, resolved from `node_modules`); start with
`node dist/server.js`. Listens on `PORT` (default 4000).

Environment (see root `.env.example`): `MONGODB_URI`, `REDIS_URL`,
`JWT_SECRET` / `JWT_REFRESH_SECRET` (>= 32 chars, required in production),
`CORS_ALLOWED_ORIGINS`, optional `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` /
`GOOGLE_API_KEY` (+ `*_MODEL` overrides, which must be in the
supported-model allow-list or the API refuses to boot), `LLM_TIMEOUT_MS`
(per-run LLM deadline, default 60000), `LOG_LEVEL`, and `WEB_DIST_DIR`
(optional override for the built web app directory; default `apps/web/dist`,
served with SPA fallback in production when present).

## Routes

Phase 1: `GET /health`, `GET /readiness`,
`POST /api/v1/auth/register|login|refresh|logout`, `GET /api/v1/me`,
`POST|GET /api/v1/organizations`, `GET|PATCH /api/v1/organizations/:id`,
`GET /api/v1/organizations/:id/members`.

Phase 2 (agents + runtime). All require `Authorization: Bearer <access>`
and `X-Organization-Id`; membership is always verified against the DB.

- `GET /api/v1/providers` — all supported providers:
  `{data:{providers:[{name,configured,models,defaultModel}]}}` (never keys).
- `GET /api/v1/agents?search&status&provider&page&limit`,
  `POST /api/v1/agents` (201), `GET|PATCH|DELETE /api/v1/agents/:id`
  (DELETE cascades conversations + messages).
- `POST|GET /api/v1/agents/:agentId/conversations` (own conversations only).
- `GET|DELETE /api/v1/conversations/:id` (GET returns
  `{data:{conversation,messages}}`, most recent 500 messages).
- `POST /api/v1/conversations/:id/messages` `{content}` →
  `{data:{userMessage,assistantMessage}}`.
- `POST /api/v1/conversations/:id/messages/stream` `{content}` → SSE:
  `token` events `{delta}`, then `done` `{userMessage,assistantMessage}` or
  `error` `{code,message,assistantMessage?}`; `: heartbeat` comments every
  15s. Client disconnect aborts the provider request.

### Authorization & safety rules

- Cross-tenant agents/conversations read as 404 (no existence leak);
  a tenant header without membership is 403 `NOT_MEMBER`.
- Any member may list/view/run agents and create their own; only the agent
  owner or an org admin/owner may update/delete it (403 otherwise).
- Conversations are private to their owner — even org admins get 404.
- Disabled agents cannot run (409 `AGENT_DISABLED`); a provider without a
  server API key fails clearly (503 `PROVIDER_NOT_CONFIGURED`) before any
  message is saved. Provider failures map to safe codes
  (`PROVIDER_RATE_LIMITED` 429, `PROVIDER_TIMEOUT` 504,
  `PROVIDER_AUTH_FAILED`/`PROVIDER_UNAVAILABLE`/`PROVIDER_INVALID_REQUEST`
  502) with no vendor bodies or keys leaked.
- The user message is saved before the run; the assistant reply is always
  saved as `complete`, `incomplete` (client cancel, partial kept), or
  `failed` (provider error, partial kept). Non-streaming failures return
  the error envelope with both saved messages in `error.details`.
- Context: agent instructions as system prompt + at most 20 prior
  complete messages / 24000 chars (oldest trimmed), then the new message.
- Stricter rate limits: agent/conversation creation 60/15min, message
  runs/streaming 30/min (in addition to the global API limit).

### Memory + RAG (Phase 3)

- `GET|POST /api/v1/agents/:agentId/memories`,
  `DELETE /api/v1/agents/:agentId/memories/:memoryId` — long-term memory,
  private to the calling user within org+agent scope. Secret-looking
  content is refused (422). Agents carry `memoryEnabled` and
  `knowledgeBaseIds` (validated against the caller's organization).
- `GET|POST /api/v1/knowledge-bases`, `GET|PATCH|DELETE
  /api/v1/knowledge-bases/:id` (delete cascades documents + chunks; owner
  or org admin only for modify/delete).
- `GET /api/v1/knowledge-bases/:id/documents`,
  `POST /api/v1/knowledge-bases/:id/documents` (raw file bytes,
  `X-File-Name` header; PDF/TXT/DOCX by magic bytes; 202 + background
  processing with `pending/processing/completed/failed`),
  `POST .../documents/:documentId/reprocess`,
  `DELETE .../documents/:documentId`.
- Assistant messages may carry `sources` (filename, chunk index, score,
  snippet) and `contextWarnings` (honest retrieval notes: keyword
  fallback, Atlas fallback, no relevant excerpts, provider failure).
- Embeddings: Google `gemini-embedding-001` (768 dims) or OpenAI
  `text-embedding-3-small`; `EMBEDDING_PROVIDER` picks the preference.
  No key = ingestion refused (`EMBEDDING_NOT_CONFIGURED`), memory recall
  keyword-only with a warning. `VECTOR_SEARCH_INDEX` enables Atlas
  `$vectorSearch` (vector field `embedding`, filter fields
  `organizationId`/`knowledgeBaseId`); otherwise in-app cosine fallback.

### Tool calling (Phase 4)

- `GET /api/v1/tools` — catalog with JSON-Schema inputs, configured flags
  (never keys) and the organization switch per tool.
  `PATCH /api/v1/tools/:name` `{enabled}` — org admin only.
- Agents carry `toolNames` (validated against the registry; new agents
  default to `calculator`, `date_time`, `knowledge_search`,
  `memory_search`). A tool is offered to the model only when org-enabled
  + attached + configured + role-permitted, re-checked at execution.
- Runtime loop: max 5 model rounds / 10 tool executions per run, per-tool
  deadline `TOOL_TIMEOUT_MS`, failures returned to the model as results,
  call log persisted on the assistant message (`toolCalls`), SSE
  `tool_call` events during streaming, Stop cancels tool execution.
- Sensitive calls (non-GET `http_request`) pause the run:
  `approval_required` SSE event / `approval` in the JSON response, then
  `POST /api/v1/conversations/:id/tool-approvals/:approvalId`
  `{decision: "approve"|"reject"}` resumes it. Owner-only, single-use,
  15-minute expiry, policy re-checked on approval.
- `web_search` needs `TAVILY_API_KEY` or `BRAVE_SEARCH_API_KEY`
  (`SEARCH_PROVIDER` picks when both exist); unconfigured = excluded,
  never faked. `http_request` is SSRF-hardened (public-IP-only DNS
  validation, IP-pinned connect with TLS SNI verification, redirect
  re-validation, optional `HTTP_TOOL_ALLOWED_HOSTS`, no auth headers from
  the model). `mongodb_query` is read-only over allow-listed logical
  collections with bounded filters — no free-form queries.
