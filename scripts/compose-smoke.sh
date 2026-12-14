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


# --- Process-restart approval recovery (real SIGKILL, real MongoDB) ---
# Two independent human approvals pause a workflow; the API container is
# killed abruptly (not graceful shutdown) and restarted as a new
# process. Pending approvals + LangGraph checkpoints must survive in
# MongoDB, startup sweepers must not touch valid approvals, each
# decision resumes only its own interrupt, an approval expiring during
# downtime fails closed, and an execution claimed-then-crashed (lease
# expired, decision recorded) is failed closed by orphan recovery with
# the decision preserved — never resumed twice.
echo "compose-smoke: approval restart recovery (SIGKILL api, real MongoDB)"
RESTART_STATE="$WORK/approval-restart-state.json"
approval_phase() {
  local out="$WORK/approval-phase-$1.log"
  if python3 scripts/approval-restart-smoke.py "$BASE" "$RESTART_STATE" "$1" >"$out" 2>&1; then
    cat "$out"
  else
    cat "$out"
    # Surface the helper's last diagnostic lines in the annotation
    # (sanitized: no bearer tokens/passwords), not just the phase name.
    local detail
    detail="$(tail -n 3 "$out" | sed -E 's/(Bearer|password|token)[^ ,}]*/\1=[redacted]/gi' | tr '\n' ' ' | cut -c1-400)"
    fail "approval restart phase $1 failed: $detail"
  fi
}
kill_and_restart_api() {
  local label="$1" cid_before pid_before cid_after pid_after
  cid_before="$("${COMPOSE[@]}" ps -q api)"
  pid_before="$(docker inspect -f '{{.State.Pid}}' "$cid_before")"
  [ -n "$pid_before" ] && [ "$pid_before" != "0" ] \
    || fail "[$label] could not read api pid before kill"
  "${COMPOSE[@]}" kill api >/dev/null || fail "[$label] docker compose kill api failed"
  sleep 2
  if curl -fsS "$BASE/health" >/dev/null 2>&1; then
    fail "[$label] api still answering after SIGKILL"
  fi
  "${COMPOSE[@]}" up -d api >/dev/null || fail "[$label] api restart failed"
  verify_stack "$label"
  cid_after="$("${COMPOSE[@]}" ps -q api)"
  pid_after="$(docker inspect -f '{{.State.Pid}}' "$cid_after")"
  [ -n "$pid_after" ] && [ "$pid_after" != "0" ] && [ "$pid_after" != "$pid_before" ] \
    || fail "[$label] api pid did not change across kill/restart ($pid_before -> $pid_after)"
  echo "compose-smoke [$label]: api SIGKILLed (pid $pid_before) and restarted as new process (pid $pid_after) — SUCCESS"
}
approval_phase setup
EXEC_ID="$(python3 -c "import json;print(json.load(open('$RESTART_STATE'))['executionId'])")"
# Approvals + checkpoints are really in MongoDB, not process memory.
mongo_counts="$("${COMPOSE[@]}" exec -T -e APP_PW="$APP_PW" mongo mongosh --quiet \
  -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow --eval "
    const e = db.workflowexecutions.findOne({_id: ObjectId('$EXEC_ID')});
    print(e.status + ':' + e.approvals.filter(a => a.status === 'pending').length
      + ':' + db.workflowcheckpoints.countDocuments({threadId: '$EXEC_ID'}));" \
  | tail -n 1 | tr -d '[:space:]')"
case "$mongo_counts" in
  waiting_approval:2:[1-9]*) ;;
  *) fail "approvals/checkpoints not persisted in MongoDB (got $mongo_counts)" ;;
esac
echo "compose-smoke: 2 pending approvals + checkpoints persisted in MongoDB ($mongo_counts) — SUCCESS"
kill_and_restart_api "approval restart 1"
approval_phase verify-pending
approval_phase decide-first
kill_and_restart_api "approval restart 2"
approval_phase verify-after-first
approval_phase decide-second
# Expiry during downtime: kill api, move one approval past its TTL in
# MongoDB, restart — startup sweeper must fail it closed.
approval_phase setup-expiry
EXPIRY_ID="$(python3 -c "import json;print(json.load(open('$RESTART_STATE'))['expiryExecutionId'])")"
"${COMPOSE[@]}" kill api >/dev/null || fail "kill api before expiry phase failed"
sleep 2
"${COMPOSE[@]}" exec -T -e APP_PW="$APP_PW" mongo mongosh --quiet \
  -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow --eval "
    db.workflowexecutions.updateOne({_id: ObjectId('$EXPIRY_ID')},
      {\$set: {'approvals.0.expiresAt': new Date(Date.now() - 1000).toISOString()}});" \
  >/dev/null || fail "could not expire approval in MongoDB"
"${COMPOSE[@]}" up -d api >/dev/null || fail "api restart after expiry failed"
verify_stack "approval expiry restart"
approval_phase verify-expired
# Crash after claim, before resume: kill api, record the claim exactly
# as claimApproval does (approved + running + expired drive lease),
# restart — orphan recovery must fail closed, preserving the decision.
approval_phase setup-orphan
ORPHAN_ID="$(python3 -c "import json;print(json.load(open('$RESTART_STATE'))['orphanExecutionId'])")"
USER_ID="$(python3 -c "import json;print(json.load(open('$RESTART_STATE'))['userId'])")"
"${COMPOSE[@]}" kill api >/dev/null || fail "kill api before orphan phase failed"
sleep 2
"${COMPOSE[@]}" exec -T -e APP_PW="$APP_PW" mongo mongosh --quiet \
  -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow --eval "
    db.workflowexecutions.updateOne({_id: ObjectId('$ORPHAN_ID')}, {
      \$set: {status: 'running', 'approvals.0.status': 'approved',
        'approvals.0.decision': 'approve', 'approvals.0.decidedBy': '$USER_ID',
        'approvals.0.decidedAt': new Date().toISOString(),
        runLeaseUntil: new Date(Date.now() - 1000)},
      \$unset: {pendingApproval: '', runOwnerId: ''}});" \
  >/dev/null || fail "could not simulate claimed-then-crashed execution"
"${COMPOSE[@]}" up -d api >/dev/null || fail "api restart after orphan phase failed"
verify_stack "approval orphan restart"
approval_phase verify-orphan
echo "compose-smoke: approval process-restart recovery — SUCCESS"

# Unauthenticated access from the host ports must be refused.
if "${COMPOSE[@]}" exec -T mongo mongosh --quiet agentflow --eval 'db.compose_smoke_markers.countDocuments({})' >/dev/null 2>&1; then
  fail "unauthenticated MongoDB read unexpectedly succeeded"
fi
if "${COMPOSE[@]}" exec -T -e REDISCLI_AUTH= redis redis-cli ping 2>/dev/null | grep -q PONG; then
  fail "unauthenticated Redis PING unexpectedly succeeded"
fi
echo "compose-smoke: unauthenticated Mongo/Redis refused — SUCCESS"
echo "Docker compose smoke: SUCCESS"
