#!/usr/bin/env bash
# Full docker-compose verification: clean boot AND restart against the
# existing volume. Proves replica-set init (mongo-init), Redis, API
# health/readiness, production static serving of the built web app
# (root page + SPA fallback) with API routes still returning JSON, and
# that data written before a restart survives it (non-destructive init).
#
# Usage: bash scripts/compose-smoke.sh
#   COMPOSE_SMOKE_PROJECT=name  isolated compose project name (CI sets a
#                               unique one per run so volumes/networks can
#                               never collide with anything else)
#   COMPOSE_SMOKE_KEEP=1        leave the stack running afterwards
#   COMPOSE_SMOKE_FRESH=1       start from `docker compose down -v`.
#                               DESTRUCTIVE to that project's mongo volume,
#                               so it is refused unless COMPOSE_SMOKE_PROJECT
#                               is set explicitly (isolated project) or
#                               COMPOSE_SMOKE_ALLOW_VOLUME_DELETE=1 is given.
# Runs in CI as the mandatory `compose-smoke` job and locally in any
# environment with Docker. Uses only the dev-only compose values.
set -euo pipefail
cd "$(dirname "$0")/.."

API_PORT="${AGENTFLOW_API_PORT:-4000}"
BASE="http://localhost:${API_PORT}"
WORK="$(mktemp -d)"
MARKER="compose-smoke-$(date +%s)-$$"

# Isolated temp env/secrets: never touches the developer's .env/.secrets.
bash scripts/init-env.sh --output "$WORK/.env" --secrets-dir "$WORK/.secrets" >/dev/null
# Prove reserved-char passwords connect end-to-end (Mongo app + Redis +
# API URI encoding) through the documented Compose .env escaping: a
# literal $ is written $$ in the file, Compose interpolation passes one
# $ to the services, and scripts/migrate-mongo-auth.sh (which reads the
# file directly) must unescape $$ the same way or it would authenticate
# with a different password. Actual passwords: root%40$@:/smoke,
# p%40$@:/smoke, r%24$@:/smoke. No shell exports: the file is the source.
sed -i \
  -e 's|^MONGO_ROOT_PASSWORD=.*|MONGO_ROOT_PASSWORD=root%40$$@:/smoke|' \
  -e 's|^MONGO_APP_PASSWORD=.*|MONGO_APP_PASSWORD=p%40$$@:/smoke|' \
  -e 's|^REDIS_PASSWORD=.*|REDIS_PASSWORD=r%24$$@:/smoke|' \
  "$WORK/.env"
# Compose resolves ./.secrets relative to the project dir; point the keyfile
# mount at the temp copy via a bind override is complex, so copy only if absent
# is wrong — instead run from a temp overlay: set COMPOSE_FILE with override.
cat > "$WORK/override.yml" <<EOF
services:
  mongo:
    volumes:
      - $WORK/.secrets/mongo-keyfile:/run/secrets/mongo-keyfile:ro
EOF
COMPOSE=(docker compose --env-file "$WORK/.env" -f docker-compose.yml -f "$WORK/override.yml")
if [ -n "${COMPOSE_SMOKE_PROJECT:-}" ]; then
  COMPOSE+=(--project-name "$COMPOSE_SMOKE_PROJECT")
fi

fail() {
  echo "::error title=compose-smoke::$1"
  echo "--- docker compose ps ---"
  "${COMPOSE[@]}" ps || true
  echo "--- mongo-init logs ---"
  "${COMPOSE[@]}" logs mongo-init 2>&1 | tail -30 || true
  echo "--- api logs ---"
  "${COMPOSE[@]}" logs api 2>&1 | tail -60 || true
  exit 1
}

cleanup() {
  # Never deletes volumes: plain `down` keeps the mongo data volume.
  if [ "${COMPOSE_SMOKE_KEEP:-}" != "1" ]; then
    "${COMPOSE[@]}" down >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

verify_stack() {
  local label="$1"
  local deadline=$((SECONDS + 120))
  until curl -fsS "$BASE/health" >"$WORK/health.json" 2>/dev/null; do
    [ "$SECONDS" -lt "$deadline" ] || fail "[$label] /health did not respond within 120s"
    sleep 2
  done
  grep -qx '{"status":"ok"}' "$WORK/health.json" \
    || fail "[$label] /health body unexpected: $(cat "$WORK/health.json")"

  deadline=$((SECONDS + 120))
  until curl -fsS "$BASE/readiness" >"$WORK/readiness.json" 2>/dev/null \
    && grep -qx '{"status":"ready"}' "$WORK/readiness.json"; do
    [ "$SECONDS" -lt "$deadline" ] \
      || fail "[$label] /readiness did not confirm MongoDB+Redis: $(cat "$WORK/readiness.json" 2>/dev/null)"
    sleep 2
  done

  # Production static serving: root page and SPA fallback return the built
  # web app, while unknown API routes stay JSON 404.
  curl -fsS "$BASE/" >"$WORK/root.html" 2>/dev/null \
    || fail "[$label] GET / failed (built web app not served)"
  grep -qi '<title>AgentFlow AI</title>' "$WORK/root.html" \
    || fail "[$label] GET / did not return the AgentFlow web app"
  curl -fsS "$BASE/dashboard/agents" >"$WORK/spa.html" 2>/dev/null \
    || fail "[$label] SPA fallback GET /dashboard/agents failed"
  grep -qi '<title>AgentFlow AI</title>' "$WORK/spa.html" \
    || fail "[$label] SPA fallback did not return the web app"
  local api_code
  api_code="$(curl -s -o "$WORK/api404.json" -w '%{http_code}' "$BASE/api/v1/does-not-exist")"
  [ "$api_code" = "404" ] || fail "[$label] unknown API route returned $api_code, expected 404"
  grep -q '"code":"NOT_FOUND"' "$WORK/api404.json" \
    || fail "[$label] unknown API route did not return JSON NOT_FOUND: $(cat "$WORK/api404.json")"

  # Replica set really has a primary (not just a pingable mongod), and
  # Redis really answers.
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval \
    'db.hello().isWritablePrimary ? quit(0) : quit(1)' \
    || fail "[$label] MongoDB node is not replica-set PRIMARY"
  [ "$("${COMPOSE[@]}" exec -T redis redis-cli ping 2>/dev/null | tr -d '\r')" = "PONG" ] \
    || fail "[$label] Redis did not answer PING"

  echo "compose-smoke [$label]: health, readiness, web root, SPA fallback, API 404, Mongo PRIMARY, Redis PONG — SUCCESS"
}

if [ "${COMPOSE_SMOKE_FRESH:-}" = "1" ]; then
  if [ -z "${COMPOSE_SMOKE_PROJECT:-}" ] && [ "${COMPOSE_SMOKE_ALLOW_VOLUME_DELETE:-}" != "1" ]; then
    echo "::error title=compose-smoke::COMPOSE_SMOKE_FRESH=1 would run 'docker compose down -v' on the default project and delete its mongo volume. Set COMPOSE_SMOKE_PROJECT to an isolated name, or COMPOSE_SMOKE_ALLOW_VOLUME_DELETE=1 if you really mean it." >&2
    exit 1
  fi
  echo "compose-smoke: COMPOSE_SMOKE_FRESH=1 — removing isolated stack and its mongo volume"
  "${COMPOSE[@]}" down -v
fi

echo "compose-smoke: clean boot (docker compose up --build)"
"${COMPOSE[@]}" up --build -d || fail "docker compose up --build failed"
verify_stack "clean boot"

# The migration script reads the same .env file directly: with $$-escaped
# passwords it must authenticate as root/app with the single-$ actual
# passwords (idempotent re-apply against the running stack).
echo "compose-smoke: migrate-mongo-auth with $$-escaped passwords in .env"
COMPOSE_FILE="docker-compose.yml:$WORK/override.yml" \
  COMPOSE_SMOKE_PROJECT="${COMPOSE_SMOKE_PROJECT:-}" \
  bash scripts/migrate-mongo-auth.sh --env-file "$WORK/.env" \
  || fail "migrate-mongo-auth failed with $$-escaped passwords"
echo "compose-smoke: $$ unescape + root/app auth — SUCCESS"

# Operator cipher-status CLI against real MongoDB: aggregates only,
# exit 0 when no cipher needs a previous key.
echo "compose-smoke: cipher-status CLI in api container"
status_json="$("${COMPOSE[@]}" exec -T api bun apps/api/dist/cipher-status.js)" \
  || fail "cipher-status CLI failed: $status_json"
printf '%s' "$status_json" | grep -q '"readyToRemovePreviousKeys": true' \
  || fail "cipher-status not ready on a fresh stack: $status_json"
printf '%s' "$status_json" | grep -q '"byFormat"' \
  || fail "cipher-status missing byFormat counts: $status_json"
echo "compose-smoke: cipher-status ready, aggregates only — SUCCESS"

# Write a marker document, then restart against the same volume: the
# marker must survive, proving mongo-init is non-destructive on restart.
APP_PW='p%40$@:/smoke'
"${COMPOSE[@]}" exec -T -e APP_PW="$APP_PW" mongo mongosh --quiet -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow --eval \
  "db.compose_smoke_markers.insertOne({ marker: '$MARKER', at: new Date() })" >/dev/null \
  || fail "could not write persistence marker to MongoDB"

echo "compose-smoke: restart against existing volume (init must be idempotent, data must survive)"
"${COMPOSE[@]}" down
# Literal-password proof: app/Redis passwords with leading/trailing/
# internal spaces plus $ @ : / supplied via the environment (exact
# values, no .env parsing). Compose must pass them byte-identical to
# mongo-init (app user sync), Redis (--requirepass) and the API
# (config must not trim), or readiness/auth below fails. Root stays
# as-is so mongo-init can still authenticate to sync the app user.
export MONGO_APP_PASSWORD='  p $ $$ @ : / smoke  '
export REDIS_PASSWORD='  r $ $$ @ : / smoke  '
APP_PW="$MONGO_APP_PASSWORD"
"${COMPOSE[@]}" up -d || fail "docker compose up after restart failed"
verify_stack "restart (spaced passwords)"
# Exact-value proof: the spaced app password authenticates, its
# trimmed variant must NOT.
if "${COMPOSE[@]}" exec -T mongo mongosh --quiet -u agentflow -p 'p $ $$ @ : / smoke' --authenticationDatabase agentflow agentflow --eval 'db.compose_smoke_markers.countDocuments({})' >/dev/null 2>&1; then
  fail "trimmed Mongo app password unexpectedly authenticated — spaces were not preserved literally"
fi
echo "compose-smoke: spaced Mongo/Redis passwords preserved literally (trimmed variant refused) — SUCCESS"

found="$("${COMPOSE[@]}" exec -T mongo mongosh --quiet -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow --eval \
  "db.compose_smoke_markers.countDocuments({ marker: '$MARKER' })" | tail -n 1 | tr -d '[:space:]')"
[ "$found" = "1" ] \
  || fail "persistence marker missing after restart (count=$found) — restart was destructive"
echo "compose-smoke [restart]: pre-restart data survived — SUCCESS"

# Unauthenticated access from the host ports must be refused.
if "${COMPOSE[@]}" exec -T mongo mongosh --quiet agentflow --eval 'db.compose_smoke_markers.countDocuments({})' >/dev/null 2>&1; then
  fail "unauthenticated MongoDB read unexpectedly succeeded"
fi
if "${COMPOSE[@]}" exec -T -e REDISCLI_AUTH= redis redis-cli ping 2>/dev/null | grep -q PONG; then
  fail "unauthenticated Redis PING unexpectedly succeeded"
fi
echo "compose-smoke: unauthenticated Mongo/Redis refused — SUCCESS"
echo "Docker compose smoke: SUCCESS"
