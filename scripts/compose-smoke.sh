#!/usr/bin/env bash
# Full docker-compose verification: clean boot AND restart against the
# existing volume. Proves replica-set init (mongo-init), Redis, API
# health/readiness, and production static serving of the built web app
# (root page + SPA fallback) with API routes still returning JSON.
#
# Usage: bash scripts/compose-smoke.sh
#   COMPOSE_SMOKE_KEEP=1   leave the stack running afterwards
#   COMPOSE_SMOKE_FRESH=1  start from `docker compose down -v` (destroys the
#                          local mongo volume — opt-in only)
# Not wired into CI yet (that needs a workflow change); run locally or in
# any environment with Docker. Uses only the dev-only compose values.
set -euo pipefail
cd "$(dirname "$0")/.."
BASE="http://localhost:4000"

fail() {
  echo "::error title=compose-smoke::$1"
  echo "--- docker compose ps ---"
  docker compose ps || true
  echo "--- mongo-init logs ---"
  docker compose logs mongo-init 2>&1 | tail -30 || true
  echo "--- api logs ---"
  docker compose logs api 2>&1 | tail -60 || true
  exit 1
}

cleanup() {
  if [ "${COMPOSE_SMOKE_KEEP:-}" != "1" ]; then
    docker compose down >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

verify_stack() {
  local label="$1"
  local deadline=$((SECONDS + 120))
  until curl -fsS "$BASE/health" >/tmp/compose-health.json 2>/dev/null; do
    [ "$SECONDS" -lt "$deadline" ] || fail "[$label] /health did not respond within 120s"
    sleep 2
  done
  grep -qx '{"status":"ok"}' /tmp/compose-health.json \
    || fail "[$label] /health body unexpected: $(cat /tmp/compose-health.json)"

  deadline=$((SECONDS + 120))
  until curl -fsS "$BASE/readiness" >/tmp/compose-readiness.json 2>/dev/null \
    && grep -qx '{"status":"ready"}' /tmp/compose-readiness.json; do
    [ "$SECONDS" -lt "$deadline" ] \
      || fail "[$label] /readiness did not confirm MongoDB+Redis: $(cat /tmp/compose-readiness.json 2>/dev/null)"
    sleep 2
  done

  # Production static serving: root page and SPA fallback return the built
  # web app, while unknown API routes stay JSON 404.
  curl -fsS "$BASE/" >/tmp/compose-root.html 2>/dev/null \
    || fail "[$label] GET / failed (built web app not served)"
  grep -qi '<title>AgentFlow AI</title>' /tmp/compose-root.html \
    || fail "[$label] GET / did not return the AgentFlow web app"
  curl -fsS "$BASE/dashboard/agents" >/tmp/compose-spa.html 2>/dev/null \
    || fail "[$label] SPA fallback GET /dashboard/agents failed"
  grep -qi '<title>AgentFlow AI</title>' /tmp/compose-spa.html \
    || fail "[$label] SPA fallback did not return the web app"
  local api_code
  api_code="$(curl -s -o /tmp/compose-api404.json -w '%{http_code}' "$BASE/api/v1/does-not-exist")"
  [ "$api_code" = "404" ] || fail "[$label] unknown API route returned $api_code, expected 404"
  grep -q '"code":"NOT_FOUND"' /tmp/compose-api404.json \
    || fail "[$label] unknown API route did not return JSON NOT_FOUND: $(cat /tmp/compose-api404.json)"

  # Replica set really has a primary (not just a pingable mongod).
  docker compose exec -T mongo mongosh --quiet --eval \
    'db.hello().isWritablePrimary ? quit(0) : quit(1)' \
    || fail "[$label] MongoDB node is not replica-set PRIMARY"

  echo "compose-smoke [$label]: health, readiness, web root, SPA fallback, API 404, Mongo PRIMARY — SUCCESS"
}

if [ "${COMPOSE_SMOKE_FRESH:-}" = "1" ]; then
  echo "compose-smoke: COMPOSE_SMOKE_FRESH=1 — removing stack and mongo volume"
  docker compose down -v
fi

echo "compose-smoke: clean boot (docker compose up --build)"
docker compose up --build -d || fail "docker compose up --build failed"
verify_stack "clean boot"

echo "compose-smoke: restart against existing volume (init must be idempotent)"
docker compose down
docker compose up -d || fail "docker compose up after restart failed"
verify_stack "restart"

echo "Docker compose smoke: SUCCESS"
