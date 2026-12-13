#!/usr/bin/env bash
# Builds the production image, runs it against real MongoDB + Redis, and
# verifies startup, health, readiness, non-root execution and graceful stop.
# Uses only fake CI values — never real secrets.
set -euo pipefail
IMAGE=agentflow-smoke:ci
NAME=agentflow-smoke
PORT="${SMOKE_PORT:-4400}"
MONGO_URI="${SMOKE_MONGODB_URI:-mongodb://localhost:27017/agentflow_smoke?replicaSet=rs0}"
REDIS_URL_VALUE="${SMOKE_REDIS_URL:-redis://localhost:6379}"

fail() {
  echo "::error title=docker-smoke::$1"
  echo "--- container logs ---"
  docker logs "$NAME" 2>&1 | tail -60 || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  exit 1
}

docker build -t "$IMAGE" . || { echo "::error title=docker-smoke::Docker image build FAILED"; exit 1; }
echo "Docker image build: SUCCESS"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --network host \
  -e NODE_ENV=production -e PORT="$PORT" \
  -e MONGODB_URI="$MONGO_URI" -e REDIS_URL="$REDIS_URL_VALUE" \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e JWT_REFRESH_SECRET="$(openssl rand -hex 32)" \
  -e TRIGGER_SECRET_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e CORS_ALLOWED_ORIGINS="http://localhost:$PORT" \
  "$IMAGE" >/dev/null || fail "container failed to start"

deadline=$((SECONDS + 60))
until curl -fsS "http://localhost:$PORT/health" >/tmp/health.json 2>/dev/null; do
  [ "$SECONDS" -lt "$deadline" ] || fail "health endpoint did not respond within 60s"
  sleep 2
done
# Contract (apps/api/src/app.ts, covered by API tests): /health is
# liveness-only and returns exactly {"status":"ok"}.
grep -qx '{"status":"ok"}' /tmp/health.json || fail "health body unexpected: $(cat /tmp/health.json)"
echo "Container startup + health check: SUCCESS"

# Contract: production /readiness leaks no internals; it returns HTTP 200
# with exactly {"status":"ready"} only when BOTH MongoDB and Redis checks
# pass, and 503 {"status":"not_ready"} otherwise. curl -f makes any 503
# retry until the deadline, so a 200 here proves both dependencies.
deadline=$((SECONDS + 60))
until curl -fsS "http://localhost:$PORT/readiness" >/tmp/readiness.json 2>/dev/null \
  && grep -qx '{"status":"ready"}' /tmp/readiness.json; do
  [ "$SECONDS" -lt "$deadline" ] || fail "readiness did not confirm MongoDB+Redis: $(cat /tmp/readiness.json 2>/dev/null)"
  sleep 2
done
echo "Readiness with MongoDB + Redis: SUCCESS"

# Production static serving: the image must serve the built web app at /
# and via SPA fallback, while unknown API routes stay JSON 404.
curl -fsS "http://localhost:$PORT/" >/tmp/root.html 2>/dev/null \
  || fail "GET / failed (built web app not served)"
grep -qi '<title>AgentFlow AI</title>' /tmp/root.html \
  || fail "GET / did not return the AgentFlow web app"
curl -fsS "http://localhost:$PORT/dashboard/agents" >/tmp/spa.html 2>/dev/null \
  || fail "SPA fallback GET /dashboard/agents failed"
grep -qi '<title>AgentFlow AI</title>' /tmp/spa.html \
  || fail "SPA fallback did not return the web app"
api_code="$(curl -s -o /tmp/api404.json -w '%{http_code}' "http://localhost:$PORT/api/v1/does-not-exist")"
[ "$api_code" = "404" ] || fail "unknown API route returned $api_code, expected 404"
grep -q '"code":"NOT_FOUND"' /tmp/api404.json \
  || fail "unknown API route did not return JSON NOT_FOUND: $(cat /tmp/api404.json)"
echo "Static web serving + SPA fallback + API 404: SUCCESS"

uid="$(docker exec "$NAME" id -u)" || fail "could not exec id in container"
[ "$uid" != "0" ] || fail "container runs as root"
echo "Non-root verification (uid=$uid): SUCCESS"

start=$SECONDS
docker stop -t 15 "$NAME" >/dev/null || fail "docker stop failed"
code="$(docker inspect -f '{{.State.ExitCode}}' "$NAME")"
[ "$code" = "0" ] || fail "container exit code $code after docker stop"
echo "Graceful shutdown ($((SECONDS - start))s, exit 0): SUCCESS"
docker rm "$NAME" >/dev/null
echo "Docker smoke: SUCCESS"
