# AgentFlow AI

Multi-tenant SaaS platform to create and manage AI Agents, connect them to LLM
providers and external tools, with RAG, Memory, Tool Calling and Workflow
Automation.

> **Phases 1–5:** production-ready architecture, monorepo, authentication +
> strict tenant isolation, a provider-agnostic LLM layer, agent CRUD,
> owner-private conversations, an agent runtime with real SSE streaming and
> client cancellation, real long-term memory, a full RAG pipeline
> (PDF/TXT/DOCX ingestion, embeddings, semantic search, cited sources),
> real tool calling with approvals, and LangGraph workflow automation
> (visual builder, conditional/parallel execution, human approval with
> durable checkpoint/resume, live execution monitor) — with a working
> console UI for all of it. Billing and invitations are later phases.

## Architecture

```
apps/
  web/        React + Vite + TypeScript + Tailwind v4 + shadcn-style UI
  api/        Node + Express + TypeScript (auth, tenancy, health, providers)
packages/
  ai/         Provider-agnostic LLM layer (LangChain) + LangGraph workflow engine
  shared/     Shared types, roles, zod schemas, API error codes
```

Dependency boundaries (enforced by package structure):

- `apps/web` never imports server code; it talks to the API over HTTP.
- `packages/ai` depends on neither app; it receives configuration by
  injection and never reads `process.env` itself.
- `apps/api` depends on `packages/ai` and `packages/shared`.
- `packages/shared` depends on nothing internal (zod only).

### Multi-tenancy

Every organization-scoped query requires an explicit `organizationId` and
verifies the caller's membership first; JWT claims alone are never trusted
for tenant access. Roles: `owner` > `admin` > `member`, enforced by RBAC
middleware. Refresh tokens rotate atomically, are stored only as SHA-256
hashes, and reuse of an old token revokes the whole token family.

### LLM layer

One interface (`LlmProvider`: `chat`, optional `stream`/`embed`) with
LangChain-backed adapters for Anthropic (Claude), OpenAI and Google
(Gemini). A provider is enabled only when its API key is present in the
environment; a missing key raises a clear `MissingProviderKeyError`.
`GET /api/v1/providers` (authenticated, tenant-scoped) lists every
supported provider with its configured flag, documented model allow-list
(`SUPPORTED_MODELS` in `packages/ai`) and default model — never keys.
Provider failures are classified into safe `ProviderError` codes
(rate_limited/auth/timeout/unavailable/invalid_request) without leaking
vendor bodies. The LangGraph agent graph (model node + tools node)
is real and unit-tested with an injected fake model **in tests only**;
Memory and RAG are implemented in Phase 3, real tool calling in
Phase 4, and workflow automation in Phase 5 (all below).

### Agents & runtime (Phase 2)

Agent CRUD, owner-private conversations, and a runtime that runs agents
against the configured provider with bounded context (system instructions
+ last 20 complete messages / 24000 chars), a per-run deadline
(`LLM_TIMEOUT_MS`), and SSE streaming (`token`/`done`/`error` events,
heartbeat comments, client disconnect aborts the provider request).
User messages are persisted before the run; assistant replies are always
persisted as complete/incomplete/failed. Cross-tenant resources read as
404; only an agent's owner or an org admin/owner can modify/delete it.
Full endpoint and authorization details: `apps/api/README.md`. Automated
tests run the runtime and streaming against an injected fake provider
marked TEST ONLY, and signal/timeout forwarding into LangChain is
unit-tested against a stub chat model; a separate live verification with a
real Google Gemini API key (held in secure storage, never in this repo)
has exercised the real provider path — see "Live verification status"
below.

### Memory + RAG (Phase 3)

Long-term memory is stored in MongoDB, strictly scoped to
organization + agent + user. Relevant memories are recalled into the agent
context within a bounded budget (semantic cosine recall when an embedding
provider is configured, documented keyword fallback otherwise, always
reported in the message's `contextWarnings` when not semantic). Explicit
facts ("my name is…", "remember that…", Arabic equivalents) are extracted
by documented heuristics after a completed run; secrets/credentials are
refused storage. Memory can be inspected, added, deleted, and toggled per
agent (`memoryEnabled`).

Knowledge bases are organization-scoped. Uploads (PDF/TXT/DOCX, raw body +
`X-File-Name`) are validated by magic bytes and extension agreement,
executables/scripts are refused, and size/count/rate limits apply.
Ingestion extracts real text (`unpdf` for PDF; `fflate` + `word/document.xml`
parsing for DOCX), chunks it with overlap, embeds it via a real provider
(Google `gemini-embedding-001` at 768 dims by default, or OpenAI
`text-embedding-3-small`), and stores chunks + vectors + metadata in
MongoDB with honest `pending/processing/completed/failed` states, deletion
and reprocessing from the stored extracted text. Retrieval embeds the
question and searches only the agent's linked knowledge bases in its
organization: MongoDB Atlas `$vectorSearch` when `VECTOR_SEARCH_INDEX` is
configured (index must define `embedding` as a vector field and
`organizationId`/`knowledgeBaseId` as filter fields), otherwise a
documented in-app cosine fallback — the fallback is never presented as
Atlas, and any Atlas failure falls back with a visible warning. Retrieved
excerpts enter the context within a bounded budget, the model is instructed
to cite source filenames and never invent facts, and the assistant message
persists its `sources` (file, chunk, score, snippet). No relevant excerpts
is reported plainly instead of fabricating an answer from the files.
Without an embedding key, ingestion is refused with
`EMBEDDING_NOT_CONFIGURED` rather than storing fake vectors.


### Tool calling (Phase 4)

Agents can call real tools during a run. A central registry
(`apps/api/src/tools`) defines each tool with Zod-validated inputs, a
JSON-Schema description for the model, permission metadata and a hard
execution deadline (`TOOL_TIMEOUT_MS`). A tool reaches a model only when
it is enabled organization-wide (admin-controlled, persisted), attached
to the agent (`toolNames`), configured on the server, and permitted for
the caller's role — and policy is re-checked at execution time, because
model output is untrusted. The runtime loop is bounded (5 model rounds,
10 tool executions per run; the final round offers no tools so the model
must answer), tool failures are returned to the model as results, every
call is persisted on the assistant message (name, redacted args, status,
result summary/error, duration), and SSE streams `tool_call` events
alongside `token`/`done`/`error`. Stop cancels generation and in-flight
tool execution.

Tools: `calculator` (safe expression parser, no eval), `date_time`
(IANA timezones), `knowledge_search` (Phase 3 RAG, cited sources),
`memory_search` (Phase 3 memory) — these four are the default for new
agents — plus opt-in `web_search` (Tavily or Brave; shown as not
configured without `TAVILY_API_KEY`/`BRAVE_SEARCH_API_KEY`, never fakes
results), `http_request`, and `mongodb_query` (read-only, allow-listed
logical collections — agents / knowledge_bases / own memories — with
bounded filter fields; no free-form queries, operator keys rejected).

HTTP tool security: http/https only, no URL credentials, standard ports
only, optional `HTTP_TOOL_ALLOWED_HOSTS` allow-list, DNS resolution with
every address required to be public unicast (private/loopback/link-local
incl. cloud metadata/CGNAT/reserved blocked for IPv4 and IPv6 incl.
mapped forms), TCP connected to the validated IP with Host/TLS SNI and
certificate verification against the hostname (DNS-rebinding resistant),
redirects handled manually and re-validated per hop (max 3; cross-host
and HTTPS-downgrade hops are blocked before sending, and every redirect
target is reclassified by the egress policy on its decoded form, so an
encoded secret or sensitive query on the same host is blocked before
transport and no hop may escalate beyond the approved/auto envelope), response size
capped, and the model may only set `accept`/`content-type` headers (no
Authorization or Cookie). Egress classification (Hardening PR4): only a
clean allowlisted HTTPS GET/HEAD (and a clean short web-search query)
runs automatically; non-GET/HEAD, plain HTTP, long/encoded queries,
taint-linked destinations/payloads and any request without an explicit
allowlist require human approval bound to the exact envelope, while
internal/metadata destinations, URL credentials and secret-shaped data
are permanently denied before approval. A bounded representation engine
(policy v3) inspects percent/Unicode/Base64 (standard and URL-safe,
padded or not, whitespace-wrapped)/Hex (raw, `0x`, byte-separated) and
indicated UTF-16LE decodings of every outbound field (search query, URL
path/query, headers, body, hostname labels) up to three encoding layers
with strict candidate/size caps: a confirmed secret in any decoded
representation is denied and no approval can pass it, decoded taint
escalates with its source, and exceeding the inspection limits escalates
instead of allowing automatic execution. `+` is a space only in URL
query keys/values and data on every other surface, Unicode surrogate-pair
escapes decode to their astral characters (lone surrogates are rejected),
and approval summaries withhold the whole web-search query or HTTP URL
when encoded taint is found or inspection limits are hit. Stage 2 adds
confirmed-secret families (Stripe secret/restricted/webhook keys, GitHub
fine-grained and OAuth/app tokens, Google `ya29.`, Tavily, Slack app
tokens and webhook URLs, and structural JWTs including `alg:none`;
publishable `pk_` keys stay public), one semantic sensitive-field model
shared by classification and redaction (`secret_key`, `authToken`,
`signing-key`, `credentials`, `jwt`, `session_id`, `secret_value`,
`client_secret_id`, `tokens` and friends across
snake/camel/kebab/quoted/escaped forms, while `tokenizer`,
`passwordless`, "secret recipe", `token_type` and placeholders pass), and opaque
high-entropy escalation: a value that cannot be proven clean requires
approval on every surface (never denial on entropy alone), including
the same value split by internal dots, colons or spaces (down to 1-2
character chunks, purely alphabetic lowercase/uppercase chunk forms
including 3-5 character pieces judged on the joined value's
entropy/distinctness/vowel share, and across subdomain labels of the
full hostname),
while UUIDs,
versions, IPs, dates and ordinary separated phrases stay automatic and
publishable keys and encodings that decode to clean public text stay
automatic. Measured corpus false positives: Git SHAs, ETag/MD5 hex and
ULIDs escalate to approval by design; Mongo ObjectIds, nanoids, slugs
and long identifiers stay automatic. Decoded values never appear in
logs, errors, summaries or classification reasons, and approvals minted
under earlier policy versions do not authorize v3 envelopes. Secret-shaped fields in tool
results and HTTP response bodies — including quoted JSON keys such as
`"password":"..."`, compound names like `access_token`, and
Unicode-escaped JSON keys such as `"pass\u0077ord":"..."` (decoded
before redaction) — are redacted
before reaching the model context or persisted logs. Retrieved memory/knowledge (including knowledge filenames, whose
frame delimiters are escaped and which are taint sources themselves, so
an identifier that appears only in a filename still escalates when
copied outbound), web content and tool outputs are
untrusted data framed outside the system role, with granular taint tracking across tool batches, workflow
steps, the current user message and conversation turns (history replayed
into a later turn's context carries its taint with it; including multiline `{{input}}`
templates; taint overlap checks
are Unicode-preserving across scripts — including Japanese, Cyrillic and
Hebrew names/phrases, with CJK character-fragment matching (including
two-character names embedded in longer unspaced runs on both the source
and outbound sides, and exact two-character non-CJK names such as
Cyrillic `Ян`) where word
spaces are absent — and run on the payload percent-decoded until stable,
so exact short-name copies such as `John%20Doe` and `Li%20Wei` (whose
two-character part falls below the general token floor; exact generic
phrases alone do not escalate), short single-token Latin names such as
`Alice` or `Bob` copied into a search query or an allowlisted URL value
(generic words and one part of a multi-token name alone do not
escalate), and deeply encoded secrets still escalate
or are denied, residual excessive encoding is denied outright, and a
taint source truncated beyond the inspected bound escalates outbound
requests instead of assuming the unseen remainder is unrelated). Escalated requests pause the run, an
`approval_required` SSE event carries the exact call, and only the
conversation owner can approve/reject (single-use, 15-minute expiry,
policy re-checked on approval) before execution resumes. There is no
shell or arbitrary code execution tool.

Provider support: all supported Claude/OpenAI/Gemini models advertise
tools through LangChain `bindTools` with a unified JSON-Schema shape;
per-agent temperature/max-output-tokens are applied via the provider
constructor (LangChain v1 ignores per-call binds for those fields).
Live tool-calling verification so far is Gemini only — see below.

### Workflow automation (Phase 5)

Workflows are multi-step automations defined in the console builder and
executed by a real LangGraph.js graph — not a visual mock. A saved
definition (steps + connections) is validated structurally (shared
validator: exactly one Start, at least one End, reachability, condition
true/false edges, per-type config, no cycles — bounded DAGs only, max 50
steps) and against the tenant (referenced agents, tools and knowledge
bases must belong to the organization; secrets in a definition are
rejected), then compiled by `compileWorkflowGraph` in `packages/ai` into
a LangGraph `StateGraph` with shared state (`input` + per-step
`outputs`). Step types: Start, Agent (through the real Agent Runtime,
including its memory/RAG/tools), LLM (provider adapter directly), Tool
(Phase 4 registry with the same org/agent/role policy), Condition
(template comparison routing to true/false edges), Knowledge Search
(Phase 3 RAG with cited sources), Memory (read/write per agent+user),
Human Approval, and End. Prompts/queries/arguments support
`{{input}}` and `{{steps.<id>.output}}` templates. Several outgoing
connections fan out in parallel and join at the next step.

Executions are first-class records (`queued`, `running`,
`waiting_approval`, `completed`, `failed`, `cancelled`) with per-step
status, bounded/redacted input/output, error and duration, streamed to
the execution monitor over SSE. Human Approval — and sensitive tool
calls, which workflow definitions cannot bypass — pause the graph with
LangGraph `interrupt()`; the checkpoint is persisted in MongoDB through
`PersistentCheckpointSaver` (LangGraph's own serde over injected
storage), so approve/reject resumes from the exact pause point even
after a service restart, against the definition snapshot taken at run
time. Approvals are single-use, owner-or-admin only, and expire
(`WORKFLOW_APPROVAL_TTL_MS`). Bounds: per-step timeout
(`WORKFLOW_STEP_TIMEOUT_MS`, a step may lower it), whole-execution
deadline (`WORKFLOW_EXECUTION_TIMEOUT_MS`, approval waits excluded),
LangGraph `recursionLimit`, and rate-limited run creation. Stop aborts
in-flight work for real (and `cancelRequested` is checked per step for
executions owned by another process). Run creation is idempotent with a
client key; re-running a finished execution that may perform sensitive
actions needs explicit confirmation, and sensitive tools still ask for
fresh approval. A failed sensitive tool is never auto-retried.
Approvals are independent per interrupt (Hardening PR2): each pending
approval has its own public id in `pendingApprovals`, a decision must name
that id and resumes only that interrupt (parallel approvals stay paused),
decisions are atomic single-use and record `decidedBy`/`decidedAt`, and an
approval that expires fails the execution (sweeper + decision-time check,
both firing `workflow.failed` exactly once)
instead of approving implicitly. Internal LangGraph interrupt/checkpoint
ids are never exposed. Executions paused before PR2 have no interrupt
binding: their legacy approval is still shown in `pendingApprovals`
(marked `legacy`, synthetic public id, no internal ids) but can never
resume the graph — a decision attempt or expiry fails the execution
closed (firing `workflow.failed`) and the workflow must be re-run.
Restart recovery: pending approvals and checkpoints live in MongoDB, so
killing and restarting the API process loses nothing and each decision
still resumes only its own interrupt. A drive lease (heartbeat-renewed)
marks the process running an execution; if it dies after claiming a
decision but before/during the resume, startup/periodic orphan recovery
fails that execution closed — decision record preserved, pending
siblings cancelled, clear re-run error — instead of resuming twice or
staying `running` forever. A live lease held by another API instance is
never touched. This is proven against real MongoDB in CI compose-smoke
(SIGKILL + restart of the API container), separately from the
simulated-instance-restart unit tests.

Known limits: no loops/cycles (by design), and the builder is a
structured step/connection editor rather than a drag-and-drop canvas.
Scheduled/webhook/event triggers arrived in Phase 6 (below).
Trigger/event permissions (Hardening PR3): a regular user creates a
trigger only on a target workflow they own, and must own the source
workflow too when one is named — owning the source alone never grants a
trigger on another's target; cross-owner links require explicit admin
intervention. workflow.* triggers require an explicit source. External
event actors come only from server auth (system actor is internal-only),
idempotency is scoped per actor (a pre-PR3 `event:<key>` row is honoured
only for its recorded original actor — actorless legacy rows are neither
returned nor resumed, and actorless legacy event jobs dead-letter as
unverifiable instead of dispatching, while schedule/webhook jobs, whose
authority is the trigger itself, are unaffected), and an unauthorized
event never disables a valid trigger. Job execution revalidates membership, role
and ownership at the dispatch point; legacy non-compliant triggers are
disabled instead of executed, and trigger input/jobs/event payloads are
visible only to the trigger owner, the actor, or an admin (including
disable-only PATCH responses). Manual fire and job retry on a disabled
trigger are rejected before enqueueing/re-queueing instead of queueing
a job that would only dead-letter. An authorized retry (trigger
owner/admin) adopts an event job whose original actor has since lost
permission — the actor is updated to the retrying user at re-queue time
and revalidated at dispatch — while a legacy actorless event job cannot
be retried at all. A workflow.* trigger whose source is
its own target is rejected at create/update (fan-out skips self-events,
so it could never fire; the source selector omits the target), and a
legacy self-sourced row is disabled instead of executed.

### Triggers & scheduling (Phase 6)

Workflows can start automatically through four trigger types — manual
(unchanged Phase 5 run path, plus test-fire), schedule, webhook and
event — managed in the console's Triggers section and the tenant-scoped
`/api/v1/triggers` API (owner-or-admin modification, like workflows).

- **Schedule**: 5-field cron expressions (`minute hour day month
  weekday`, lists/ranges/steps/names) evaluated in a per-trigger IANA
  time zone by a small strictly-validated parser (no new dependency).
  DST semantics: a nonexistent wall time (spring-forward gap) is
  skipped; an ambiguous wall time (fall-back fold) fires at its first
  occurrence only. Enable/disable, next run, last run and its status
  are stored on the trigger.
- **Webhook**: each trigger gets an unguessable receive path
  (`POST /api/v1/webhooks/:token`, JSON) and an HMAC secret shown
  exactly once at creation/rotation. Senders sign the raw body:
  `x-agentflow-signature: sha256=<hex HMAC-SHA256>`. The token is
  stored hashed, the secret AES-256-GCM-encrypted at rest
  (`TRIGGER_SECRET_ENCRYPTION_KEY`, or derived from `JWT_SECRET`), and
  neither ever appears in API responses or logs. Deliveries are
  rate-limited and idempotent (`x-idempotency-key`, body
  `idempotencyKey`, or body hash). No outbound request is ever made
  from webhook input, so there is no SSRF surface; the run is owned by
  the trigger owner inside its organization.
- **Events**: an event dispatcher records events per organization and
  matches enabled event triggers of that organization only. Internal
  `workflow.completed` / `workflow.failed` / `workflow.cancelled`
  events are emitted by the runtime (optionally filtered to a source
  workflow, which prevents self-trigger loops); external integrations
  post to `POST /api/v1/events` (authenticated; `workflow.*` cannot be
  forged). Every event and its processing result is in the event log.
- **Reliable delivery**: every firing becomes a durable job in a
  MongoDB-backed queue (this codebase has no BullMQ and Redis is only
  a readiness check, so no new external service was added). Jobs are
  unique per (organization, idempotency key) — schedule occurrences
  key on trigger + scheduled instant and are claimed by a conditional
  `nextRunAt` advance, so restarts and concurrent instances cannot
  double-fire. Workers claim jobs atomically with a lease (expired
  leases are reclaimed after a crash), dispatch into the existing
  WorkflowService (no second engine; human-approval and sensitive-tool
  gates apply unchanged), and retry dispatch failures that happen
  before an execution exists with exponential backoff
  (`TRIGGER_RETRY_BASE_MS`) up to the trigger's max attempts, then
  dead-letter for manual retry from the UI. Once an execution exists
  the job succeeds and the execution record owns the outcome — a
  failed or sensitive run is never silently re-executed. Overlap
  policy per trigger: `skip_if_running` (default) or `allow`.
  `skip_if_running` is enforced by an atomic per-workflow reservation
  (conditional update on the workflow document, leased and
  token-released) held across the active-execution check and run
  creation, so a concurrent batch of jobs cannot all observe zero
  active executions and all start. Event fan-out is resumable: events
  stay `pending` with persisted matched-trigger/job progress until
  fan-out completes, and an idempotent retry of a pending/failed event
  resumes it without duplicating already-enqueued jobs.
  Poll interval and per-process concurrency:
  `TRIGGER_POLL_MS` / `TRIGGER_CONCURRENCY`.

Not yet live-proven: trigger dispatch against a real MongoDB cluster
with multiple API instances (atomic-claim logic is unit-tested against
in-memory mirrors of the Mongo semantics and exercised by CI Compose
startup, but no multi-instance live run was performed), and webhook
delivery from a real external sender.


## Local development

Prerequisites: [Bun](https://bun.sh) 1.4+, MongoDB and Redis (or Docker).

```bash
bun install
bun run init-env            # generates .env secrets + .secrets/mongo-keyfile (idempotent)
docker compose up -d mongo mongo-init redis   # or use your own MongoDB/Redis
bun run dev                 # API on http://localhost:4000
bun run dev:web             # Web on http://localhost:5173 (proxies /api, /health)
```

Full stack in Docker: `bun run init-env && docker compose up --build`.
Compose is local-development only, hardened by default: API/Mongo/Redis
bind 127.0.0.1 (widen via AGENTFLOW_*_BIND only explicitly, behind TLS),
MongoDB requires auth (root + least-privilege app user) with a replica-set
keyfile, and Redis requires a password. Secrets live in .env/.secrets
(git- and docker-ignored, never in the image); the API container receives
an explicit environment, never the Mongo root password.

### Migrating a pre-auth volume (data preserved, never down -v)
1. `bun run init-env` (warns if a mongo-data volume exists).
2. With the old stack running: `bash scripts/migrate-mongo-auth.sh` —
   creates root + app users from .env via the localhost exception and
   verifies both logins. Idempotent; also the password-rotation path.
3. `docker compose up --build`; pre-migration data and webhooks survive,
   unauthenticated host access is refused. If auth fails, mongo-init exits
   immediately naming the migration script.
Break-glass (root password lost) — the single supported recovery path:
1. Set a NEW `MONGO_ROOT_PASSWORD` in `.env` (remove any
   `MONGO_ROOT_PASSWORD_PREVIOUS`); keep `.secrets/mongo-keyfile` in place.
2. Run `bash scripts/migrate-mongo-auth.sh --break-glass`. The script
   stops the stack (`api`, `mongo-init`, `mongo`) first, then refuses to
   proceed while any other running container mounts the existing
   `mongo-data` volume, so no second mongod can ever open the same data.
   It recreates only the same Compose `mongo` service on that same volume
   temporarily without `--auth`/`--keyFile` and with no published port
   (reachable solely via `docker compose exec`), resets root + app users
   from `.env`, then recreates the normal authenticated `mongo` service
   and verifies both logins and unauthenticated refusal. On failure it
   still restores the authenticated service rather than leaving the
   no-auth temporary running.
3. `docker compose up --build` to return the stack to normal.
Never start a standalone mongod against the volume, never create a
replacement volume, and never delete the volume (`down -v`); recovery
reuses the existing data exactly as-is and is safe to re-run.

### Rotating secrets
- Rolling deploy of keyring code: cipher writes default to v1
  (TRIGGER_SECRET_CIPHER_WRITE_VERSION=v1) so pre-keyring replicas can
  still decrypt new/rotated webhook secrets. Only after every replica
  runs keyring code, set TRIGGER_SECRET_CIPHER_WRITE_VERSION=v2 and
  redeploy; ciphers then upgrade lazily on delivery. Do not rotate the
  trigger key itself until that rollout completes.
- Trigger key (rolling-safe, three stages): (1) distribute — set
  TRIGGER_SECRET_ENCRYPTION_KEY_NEXT to the new key and
  TRIGGER_SECRET_KEY_ROTATION_STAGE=distribute on EVERY replica; the
  old current still encrypts and NEXT only decrypts. (2) Verify every
  replica runs that config. (3) promote — NEXT becomes
  TRIGGER_SECRET_ENCRYPTION_KEY, the old key moves to
  TRIGGER_SECRET_ENCRYPTION_KEY_PREVIOUS, stage=promote and
  TRIGGER_SECRET_KEY_ROTATION_FLEET_READY=true; boot refuses promotion
  without the attestation, and a still-distributing replica decrypts
  promoted writes via NEXT without downgrading them. Rollback before
  promotion: drop NEXT/stage. Rollback after: reverse current/PREVIOUS
  under the same gate. Webhook ciphers lazily re-wrap (CAS) on
  delivery; remove a previous key ONLY after the cipher-status check
  (below) reports readyToRemovePreviousKeys=true. Passwords with
  reserved chars (% $ @ : /) are supported: keep them in the separate
  *_PASSWORD variables (the API encodes the complete URI component);
  in a Compose .env file write a literal $ as $$ so Compose
  interpolation passes one $ through — scripts/migrate-mongo-auth.sh
  applies the same $$ unescape when reading .env directly, so it
  authenticates with the actual single-$ password. Passwords are
  preserved literally everywhere (API config, scripts, Compose):
  leading/trailing/internal spaces are part of the credential and
  are never trimmed; a whitespace-only value is a real password,
  only an absent/empty variable means none. Supply space-padded
  passwords via the environment/secret store so the exact value
  reaches every service (unquoted .env parsing may trim them).
  If mongo-init reports MongoDB authentication failed it stops
  immediately (no 180s retry) and points at the migration script;
  connection/not-ready states still wait with a bounded timeout.
- Cipher-status check (operator CLI, no HTTP endpoint):
  `docker compose exec api bun apps/api/dist/cipher-status.js`
  (locally: `bun run cipher-status` with env pointing at the DB).
  It prints one JSON object with cipher counts by format (v1/v2/
  unknown) and keyId, needsRewrap, undecryptable and unknownFormat
  counts, the keyring as keyIds+roles, and readyToRemovePreviousKeys.
  It never prints key material, passwords, IVs or cipher data. Exit
  code 0 means safe to remove previous/JWT-legacy material; exit 2
  means NOT ready — keep every previous key. Any undecryptable or
  unknown-format row keeps ready=false and migrationComplete=false,
  so a stranded cipher can never be counted as migrated.
- JWT_SECRET rotation: copy the OLD value to JWT_SECRET_PREVIOUS
  (decrypt-only legacy material; it never signs tokens and never
  encrypts new webhook secrets), set the new JWT_SECRET, and redeploy
  every replica with both values. Webhooks created when the trigger
  key was JWT-derived keep decrypting via JWT_SECRET_PREVIOUS and
  re-wrap (CAS) to the dedicated/current key on delivery. Remove
  JWT_SECRET_PREVIOUS only after cipher-status reports
  readyToRemovePreviousKeys=true; dropping it earlier strands dormant
  JWT-derived webhooks (they answer 404).
- Mongo root password: copy the current value to
  MONGO_ROOT_PASSWORD_PREVIOUS in .env, set MONGO_ROOT_PASSWORD to the
  new value, run scripts/migrate-mongo-auth.sh (authenticates with the
  previous password first, updates root+app, verifies new logins), then
  remove MONGO_ROOT_PASSWORD_PREVIOUS. App/Redis passwords: update .env,
  run the migration script (Mongo app) / restart redis+api (Redis). Keyfile: replace
  .secrets/mongo-keyfile and restart mongo.

### Production
Use managed MongoDB (Atlas mongodb+srv, TLS, least-privilege user, IP
allowlist, vector index) and managed Redis (rediss://; readiness-only
today but required by config), platform secret store instead of .env,
the image behind a TLS reverse proxy, exact CORS origins. — the API runs the
production image in production mode and serves the built web app (root page
+ SPA fallback) alongside `/api`, `/health` and `/readiness` on
http://localhost:4000. The one-shot `mongo-init` service initialises the
single-node replica set on first boot (`rs.initiate()`), is a no-op wait on
restarts against the existing volume, and the API only starts once the
replica set has a PRIMARY and Redis is healthy. Verify a clean boot plus a
restart with `bash scripts/compose-smoke.sh` (also a mandatory CI job;
its destructive fresh mode is refused outside an isolated project).

## Verification

```bash
bun run lint        # oxlint
bun run typecheck   # tsc for shared, ai, api, web
bun run test        # vitest
bun run build       # web (vite) + api (esbuild bundle)
```

CI (`.github/workflows/ci.yml`) runs audit + lint + typecheck + tests +
build, plus two mandatory Docker jobs gated by `CI Success`:
`docker-smoke` builds the production image and runs it against real
MongoDB (replica set) and Redis, verifying health, readiness, static web
serving, non-root execution and graceful shutdown; `compose-smoke` runs
the full `docker compose` stack from a clean, isolated project (replica-set
init + PRIMARY wait, Mongo/Redis readiness, health/readiness, built web
app + SPA fallback), then restarts it against the existing volume and
verifies data written before the restart survives. Host ports are
configurable via `AGENTFLOW_API_PORT` / `AGENTFLOW_MONGO_PORT` /
`AGENTFLOW_REDIS_PORT` (defaults 4000/27017/6379).

### Live verification status

Automated tests use mocks/fakes where needed (an injected fake provider
marked TEST ONLY for runtime/streaming, a stub chat model for
signal/timeout forwarding, mocked `fetch` in web tests). Separately, a
live verification was run with a real Google Gemini API key held in
secure storage (never committed, printed, or logged), using model
`gemini-2.5-flash` through the application's own provider adapter and
runtime. It proved:

- a real connection to Google Gemini and a real model reply, persisted
  as a `complete` assistant message;
- real SSE streaming: the reply arrived incrementally as `token` events
  (12 streaming chunks in the final re-test after the model-catalog fix),
  followed by a `done` event;
- Stop/cancellation: interrupting a long generation halted the stream
  and the partial reply was persisted honestly as `incomplete`;
- conversation persistence: messages were re-fetched in order after a
  reload-equivalent request, and continuing the conversation used the
  prior context correctly.

Phase 3 live verification (2026-12-11, same secure-storage Gemini key,
through the real app and runtime): a TXT document was uploaded, extracted,
chunked and embedded with real `gemini-embedding-001` vectors (768 dims),
reaching `completed`; a RAG question retrieved the right excerpt
(cosine score 0.656) and `gemini-2.5-flash` answered correctly citing
`live-policy.txt`, with the source persisted on the message; explicit
facts from one conversation were extracted to long-term memory and
recalled correctly in a brand-new conversation (name + language
preference, answered in Arabic). This run also caught and fixed a real
bug: multiple system messages are rejected by Gemini via LangChain, so
instructions + memory + knowledge now merge into one system message
(regression-tested).

Phase 4 live verification (2026-12-11, same secure-storage Gemini key,
through the real app and runtime, `gemini-2.5-flash`): the model called
four tools in one run — `calculator` (123 * 456 = 56088), `date_time`
(Asia/Dubai), `knowledge_search` (retrieved the 48-hour support window
from `live-policy.txt`, source persisted), and `memory_search` (recalled
the stored favorite city) — then summarized all four results correctly.
A sensitive `http_request` POST paused the run with `approval_required`,
was approved through the API, and execution resumed. In this sandbox
every public hostname resolves to a benchmarking-range address
(198.18.0.0/15), so the SSRF guard correctly blocked the actual HTTP
egress both for GET and for the approved POST; a successful external
HTTP response therefore remains unverified live here, while the blocking
behaviour itself was exercised for real. Web search was not live-tested
(no Tavily/Brave key), and Claude/OpenAI tool calling is implemented via
the same LangChain path but not live-verified.

Phase 5 live verification (2026-12-11, same secure-storage Gemini key,
through the real app): a workflow Start -> Knowledge Search -> Agent
(`gemini-2.5-flash`) -> Condition -> Human Approval -> End ran for real —
real embeddings retrieved the 48-hour support window, the agent answered
correctly ending `WORKFLOW_OK`, the condition routed to the approval
step, the execution paused as `waiting_approval` with 8 checkpoints
persisted, and after approval it resumed and completed with every step
`completed`. A secret-pattern scan of the execution record was clean.

Transparency limits: that local live run had no MongoDB/Redis/Docker
available, so the app ran on in-memory repositories; real MongoDB and
Redis were therefore not exercised in that run. The Docker Compose CI
jobs (`docker-smoke`, `compose-smoke`) do run against real MongoDB
(replica set) and Redis, but CI evidence is not a substitute for testing
against actual production services. Claude and OpenAI have not been
live-verified with real keys yet, so not every external integration has
been exercised for real. Atlas Vector Search has not been exercised
against a real Atlas cluster yet (no cluster/index available locally);
the `$vectorSearch` path is implemented and unit-tested with a simulated
repository, and the live run used the documented in-app cosine fallback.

## Engineering decisions (ADR summary)

1. **Bun workspaces monorepo** — one lockfile, fast installs, proven in
   our previous product; Node remains the production runtime for the API.
2. **API serves the built web app** in production (single image, SPA
   fallback, API routes take precedence); Vite dev server + proxy locally.
3. **esbuild bundle for the API** — our code and `@agentflow/*` packages
   are bundled to `dist/server.js`; npm dependencies stay external.
4. **No router yet** in the web app — section navigation is React state
   until agent detail pages need real URLs.
5. **English UI with structural RTL readiness** (logical CSS properties
   and a working direction toggle); Arabic localization is a later phase.
6. **Dark console theme** with shadcn-style semantic color tokens; a light
   theme is a token redefinition, not a refactor.
7. **scrypt password hashing** from `node:crypto` — no native dependency.
8. **Fail-fast configuration** — production refuses to boot without strong
   secrets and data-store URLs; weak secrets fail in every environment.

## What is done vs next

Done (Phase 1): monorepo, config/env, MongoDB/Redis integration with
timeouts and graceful shutdown, auth + RBAC + tenant isolation, LLM
provider layer, LangGraph skeleton, logging/error handling/validation/
security middleware, responsive shell UI with honest empty states and a
live API-status check, tests, Docker, CI.

Done (Phase 2): agent CRUD with model allow-list, conversations/messages
persistence with tenant+owner isolation, agent runtime (bounded context,
timeout, classified safe provider errors), SSE streaming with heartbeat
and client-cancel propagation, providers catalog endpoint, stricter rate
limits on creation/runs, and the console UI for all of it (sign-in /
sign-up, agents list/form/detail, streaming chat with Stop, previous
conversations, settings).
Automated tests use an injected fake provider marked TEST ONLY where a
provider is needed; live Gemini verification was done separately with a
real API key (see "Live verification status" above).

Done (Phase 3): long-term memory (MongoDB persistence, org+agent+user
isolation, semantic/keyword recall, extraction heuristics, secret refusal,
per-agent toggle, console UI) and full RAG (knowledge bases, PDF/TXT/DOCX
ingestion with magic-byte validation, chunking, real embeddings, Atlas
$vectorSearch with documented cosine fallback, cited sources in answers,
honest processing states and reprocessing). Automated tests use TEST ONLY fakes for the LLM and
embedder; live Gemini verification (chat, embeddings, RAG answer with
source, memory recall across conversations) was done separately with a
real API key — see "Live verification status" above.

Done (Phase 4): central tools registry with Zod schemas and org/agent
policy, seven real tools (web search, SSRF-hardened HTTP with user
approval for non-GET, calculator, date/time, read-only allow-listed
database query, knowledge search, memory search), bounded runtime tool
loop with persisted call log and SSE tool events, and the console UI
(Tools page, per-agent tool attachment, in-chat call log and approvals).
Automated tests use TEST ONLY fakes with scripted tool calls; live
Gemini tool calling was verified separately — see "Live verification
status" above.

Done (Phase 5): visual workflow builder (nine step types, connections,
validation issues), LangGraph execution engine (shared state, conditional
routing, parallel fan-out/join, limits, real Stop), human approval and
sensitive-tool approval via interrupt with MongoDB-persisted checkpoints
and resume after restart, execution management (idempotent runs, rerun
confirmation, SSE monitor), and the console UI for all of it.
Done (Phase 6): manual/schedule/webhook/event triggers with cron +
IANA time zones and DST handling, HMAC-signed webhooks with
once-shown encrypted secrets, an organization-scoped event dispatcher
(internal workflow.* events + external ingestion), and a durable
MongoDB job queue with atomic claims, idempotency, backoff retry and
dead-letter handling, plus the Triggers console UI.
352 tests pass locally (vitest, 21 files).
Automated tests use TEST ONLY fakes; live Gemini workflow execution was
verified separately — see "Live verification status" above.

Next phases: live verification of the remaining providers (Claude,
OpenAI) with real keys, Atlas Vector Search against a real Atlas cluster,
invitations and billing, Arabic
localization.

## Security notes

No real API keys live in this repository. `.env` is git-ignored;
`.env.example` documents every variable the code reads. In production,
provide secrets through your hosting platform's secret store.
