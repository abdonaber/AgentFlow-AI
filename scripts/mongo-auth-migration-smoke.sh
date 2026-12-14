#!/usr/bin/env bash
# Migration smoke: seed a volume with pre-auth MongoDB + marker, run the
# migration script, boot the new authenticated Compose stack, prove the
# marker survived and unauthenticated access is refused. Isolated project
# only; the volume is this run's own (cleanup down -v touches nothing else).
set -euo pipefail
cd "$(dirname "$0")/.."
PROJECT="${COMPOSE_SMOKE_PROJECT:?set an isolated COMPOSE_SMOKE_PROJECT}"
WORK="$(mktemp -d)"; MARKER="migration-smoke-$(date +%s)-$$"
bash scripts/init-env.sh --output "$WORK/.env" --secrets-dir "$WORK/.secrets" >/dev/null
cat > "$WORK/override.yml" <<EOF
services:
  mongo:
    volumes:
      - $WORK/.secrets/mongo-keyfile:/run/secrets/mongo-keyfile:ro
EOF
COMPOSE=(docker compose --env-file "$WORK/.env" -f docker-compose.yml -f "$WORK/override.yml" --project-name "$PROJECT")
cleanup() { docker rm -f "${PROJECT}-seed" >/dev/null 2>&1 || true; "${COMPOSE[@]}" down -v >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
# Public-safe diagnostics: failures surface as GitHub Actions annotations
# (CI logs may be unavailable). Secret values from the generated .env,
# credentialed URIs and long hex tokens are redacted before printing.
sanitize() {
  local text="$1" secret
  if [ -f "$WORK/.env" ]; then
    while IFS='=' read -r _k secret; do
      case "$_k" in *PASSWORD*|*SECRET*|*KEY*) [ -n "$secret" ] && text="${text//$secret/[redacted]}";; esac
    done < "$WORK/.env"
  fi
  printf '%s' "$text" | sed -E \
    -e 's#(mongodb(\+srv)?://)[^/@[:space:]]+@#\1[redacted]@#g' \
    -e 's/((password|passwd|pwd|secret|token)[=: ]+)[^[:space:],}]+/\1[redacted]/gi' \
    -e 's/[0-9a-fA-F]{32,}/[redacted]/g'
}
fail() {
  local logs msg
  logs="$({ "${COMPOSE[@]}" logs --tail 25 mongo mongo-init 2>&1; docker logs --tail 25 "${PROJECT}-seed" 2>&1; } | tail -25 || true)"
  msg="$(sanitize "$1 | logs: $logs")"
  msg="${msg//'%'/%25}"; msg="${msg//$'\r'/%0D}"; msg="${msg//$'\n'/%0A}"
  echo "::error title=migration-smoke::$msg"
  printf '%s\n' "$(sanitize "$logs")" >&2
  exit 1
}
# 1) Pre-auth MongoDB on the project volume with a marker document.
echo "migration-smoke: step 1 seed pre-auth volume"
docker volume create "${PROJECT}_mongo-data" >/dev/null
docker run -d --name "${PROJECT}-seed" --hostname mongo -v "${PROJECT}_mongo-data:/data/db" mongo:7 --replSet rs0 --bind_ip_all >/dev/null || fail "seed container start failed"
initiated=""
for i in $(seq 1 30); do
  if seed_out="$(docker exec "${PROJECT}-seed" mongosh --quiet --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"mongo:27017"}]})' 2>&1)"; then initiated=1; break; fi
  case "$seed_out" in *"already initialized"*) initiated=1; break;; esac
  sleep 2
done
[ -n "$initiated" ] || fail "seed rs.initiate failed: $(printf '%s' "${seed_out:-no output}" | tail -5)"
primary=""
for i in $(seq 1 30); do
  if [ "$(docker exec "${PROJECT}-seed" mongosh --quiet --eval 'db.hello().isWritablePrimary' 2>/dev/null | tail -1 | tr -d '[:space:]')" = "true" ]; then primary=1; break; fi
  sleep 2
done
[ -n "$primary" ] || fail "seed replica set did not become writable primary within 60s"
docker exec "${PROJECT}-seed" mongosh --quiet agentflow --eval \
  "db.migration_markers.insertOne({marker:'$MARKER'})" >/dev/null || fail "seed marker failed"
docker rm -f "${PROJECT}-seed" >/dev/null
# 2) Migrate (creates root+app users; data preserved), then boot new stack.
echo "migration-smoke: step 2 migrate and boot authenticated stack"
COMPOSE_FILE="docker-compose.yml:$WORK/override.yml" COMPOSE_SMOKE_PROJECT="$PROJECT" bash scripts/migrate-mongo-auth.sh --env-file "$WORK/.env" || fail "migration script failed"
"${COMPOSE[@]}" up --build -d || fail "compose up after migration failed"
deadline=$((SECONDS + 120))
until curl -fsS "http://localhost:${AGENTFLOW_API_PORT:-4000}/readiness" 2>/dev/null | grep -qx '{"status":"ready"}'; do
  [ "$SECONDS" -lt "$deadline" ] || fail "readiness after migration timed out"; sleep 2
done
APP_PW="$(grep -E '^MONGO_APP_PASSWORD=' "$WORK/.env" | cut -d= -f2-)"
found="$("${COMPOSE[@]}" exec -T mongo mongosh --quiet -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow \
  --eval "db.migration_markers.countDocuments({marker:'$MARKER'})" 2>&1 | tail -1 | tr -d '[:space:]')" || fail "marker query after migration failed"
[ "$found" = "1" ] || fail "marker lost in migration (count=$found)"
if "${COMPOSE[@]}" exec -T mongo mongosh --quiet agentflow --eval 'db.migration_markers.countDocuments({})' >/dev/null 2>&1; then
  fail "unauthenticated read succeeded after migration"
fi
# 3) Root password rotation on the migrated volume: previous-first auth.
echo "migration-smoke: step 3 root rotation"
OLD_ROOT_PW="$(grep -E '^MONGO_ROOT_PASSWORD=' "$WORK/.env" | cut -d= -f2-)"
NEW_ROOT_PW="$(openssl rand -hex 32)"
printf 'MONGO_ROOT_PASSWORD_PREVIOUS=%s\n' "$OLD_ROOT_PW" >> "$WORK/.env"
sed -i "s|^MONGO_ROOT_PASSWORD=.*|MONGO_ROOT_PASSWORD=$NEW_ROOT_PW|" "$WORK/.env"
COMPOSE_FILE="docker-compose.yml:$WORK/override.yml" COMPOSE_SMOKE_PROJECT="$PROJECT" bash scripts/migrate-mongo-auth.sh --env-file "$WORK/.env" || fail "root rotation via migration script failed"
"${COMPOSE[@]}" exec -T mongo mongosh --quiet -u root -p "$NEW_ROOT_PW" --authenticationDatabase admin \
  --eval 'db.hello().ok' >/dev/null || fail "new root login failed after rotation"
if "${COMPOSE[@]}" exec -T mongo mongosh --quiet -u root -p "$OLD_ROOT_PW" --authenticationDatabase admin \
  --eval 'db.hello().ok' >/dev/null 2>&1; then
  fail "old root password still works after rotation"
fi
found="$("${COMPOSE[@]}" exec -T mongo mongosh --quiet -u agentflow -p "$APP_PW" --authenticationDatabase agentflow agentflow \
  --eval "db.migration_markers.countDocuments({marker:'$MARKER'})" 2>&1 | tail -1 | tr -d '[:space:]')" || fail "marker query after root rotation failed"
[ "$found" = "1" ] || fail "marker lost in root rotation (count=$found)"
echo "mongo-auth-migration-smoke: pre-auth volume migrated, marker survived, unauthenticated refused, root rotation verified — SUCCESS"
