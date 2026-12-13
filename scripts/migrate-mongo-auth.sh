#!/usr/bin/env bash
# Migrate an existing (pre-auth) mongo-data volume to authenticated MongoDB
# WITHOUT deleting data: creates/updates the root user and the least-
# privilege app user from .env, connecting from inside the mongo container
# (localhost exception works even when --auth is on but no users exist yet).
# Idempotent; also the password-rotation path (authenticate with current
# credentials first if users already exist). Never runs down -v.
# Usage: bash scripts/migrate-mongo-auth.sh [--env-file PATH]
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=".env"
[ "${1:-}" = "--env-file" ] && ENV_FILE="$2"
[ -f "$ENV_FILE" ] || { echo "migrate-mongo-auth: $ENV_FILE missing — run: bash scripts/init-env.sh" >&2; exit 1; }
get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2-; }
export MONGO_ROOT_PASSWORD="$(get MONGO_ROOT_PASSWORD)"
export MONGO_APP_PASSWORD="$(get MONGO_APP_PASSWORD)"
[ -n "$MONGO_ROOT_PASSWORD" ] && [ -n "$MONGO_APP_PASSWORD" ] || {
  echo "migrate-mongo-auth: MONGO_ROOT_PASSWORD/MONGO_APP_PASSWORD missing in $ENV_FILE — run: bash scripts/init-env.sh" >&2; exit 1; }
COMPOSE=(docker compose --env-file "$ENV_FILE")
[ -n "${COMPOSE_SMOKE_PROJECT:-}" ] && COMPOSE+=(--project-name "$COMPOSE_SMOKE_PROJECT")
# Ensure a mongo container is running (old stack, or new stack failing auth).
"${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || true
for i in $(seq 1 30); do
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval 'db.hello().ok' >/dev/null 2>&1 && break || sleep 2
done
# Passwords travel via process environment, never argv.
"${COMPOSE[@]}" exec -T \
  -e MONGO_ROOT_PASSWORD -e MONGO_APP_PASSWORD mongo mongosh --quiet --eval '
const rootPw = process.env.MONGO_ROOT_PASSWORD;
const appPw = process.env.MONGO_APP_PASSWORD;
function upsert(dbName, user, pwd, roles) {
  const d = db.getSiblingDB(dbName);
  try { d.createUser({ user, pwd, roles }); print("created " + user); }
  catch (e) {
    if (e.code === 51003 || /already exists/.test(String(e))) {
      d.updateUser(user, { pwd, roles }); print("updated " + user);
    } else if (e.code === 18 || e.code === 13) {
      // Users already exist and we are unauthenticated: authenticate as root
      // with the current password from .env, then retry once.
      if (!db.getSiblingDB("admin").auth("root", rootPw)) throw e;
      upsert(dbName, user, pwd, roles);
    } else throw e;
  }
}
upsert("admin", "root", rootPw, [{ role: "root", db: "admin" }]);
upsert("agentflow", "agentflow", appPw, [{ role: "readWrite", db: "agentflow" }]);
if (!db.getSiblingDB("admin").auth("root", rootPw)) { print("root login FAILED"); quit(1); }
if (!db.getSiblingDB("agentflow").auth("agentflow", appPw)) { print("app login FAILED"); quit(1); }
print("migrate-mongo-auth: root and app users verified");
'
echo "migrate-mongo-auth: done — now run: docker compose up --build"
