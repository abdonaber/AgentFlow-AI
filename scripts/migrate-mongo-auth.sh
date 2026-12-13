#!/usr/bin/env bash
# Migrate an existing (pre-auth) mongo-data volume to authenticated MongoDB
# WITHOUT deleting data: creates/updates the root user and the least-
# privilege app user from .env, connecting from inside the mongo container
# (localhost exception works even when --auth is on but no users exist yet).
# Idempotent; also the password-rotation path. Never deletes volumes.
#
# Rotating the root password on a volume that already has a root user:
#   1. Copy the CURRENT root password in .env to
#      MONGO_ROOT_PASSWORD_PREVIOUS.
#   2. Set MONGO_ROOT_PASSWORD to the new password.
#   3. Run this script: it authenticates with the PREVIOUS password first,
#      updates root+app to the .env values, and verifies the NEW logins.
#   4. Remove MONGO_ROOT_PASSWORD_PREVIOUS from .env.
# Re-running after rotation is safe (new password authenticates; the stale
# PREVIOUS entry is ignored). Passwords travel via process environment,
# never argv, and are never printed.
# Usage: bash scripts/migrate-mongo-auth.sh [--env-file PATH]
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE=".env"
[ "${1:-}" = "--env-file" ] && ENV_FILE="$2"
[ -f "$ENV_FILE" ] || { echo "migrate-mongo-auth: $ENV_FILE missing — run: bash scripts/init-env.sh" >&2; exit 1; }
get() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
export MONGO_ROOT_PASSWORD="$(get MONGO_ROOT_PASSWORD)"
export MONGO_APP_PASSWORD="$(get MONGO_APP_PASSWORD)"
export MONGO_ROOT_PASSWORD_PREVIOUS="$(get MONGO_ROOT_PASSWORD_PREVIOUS)"
[ -n "$MONGO_ROOT_PASSWORD" ] && [ -n "$MONGO_APP_PASSWORD" ] || {
  echo "migrate-mongo-auth: MONGO_ROOT_PASSWORD/MONGO_APP_PASSWORD missing in $ENV_FILE — run: bash scripts/init-env.sh" >&2; exit 1; }
COMPOSE=(docker compose --env-file "$ENV_FILE")
[ -n "${COMPOSE_SMOKE_PROJECT:-}" ] && COMPOSE+=(--project-name "$COMPOSE_SMOKE_PROJECT")
# Ensure a mongo container is running (old stack, or new stack failing auth).
# --no-recreate first: during root rotation the changed MONGO_ROOT_PASSWORD
# in .env would otherwise recreate the container and force a replica-set
# election mid-migration. Fall back to a plain up when no container exists.
echo "migrate-mongo-auth: ensuring mongo container is running"
"${COMPOSE[@]}" up -d --no-recreate mongo >/dev/null 2>&1 || "${COMPOSE[@]}" up -d mongo >/dev/null 2>&1 || true
# Wait for a writable PRIMARY, not just hello: user writes fail with
# NotWritablePrimary while an election is in flight after a restart.
primary=""
for i in $(seq 1 60); do
  if [ "$("${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval 'db.hello().isWritablePrimary' 2>/dev/null | tail -1 | tr -d '[:space:]')" = "true" ]; then
    primary=1; break
  fi
  sleep 2
done
[ -n "$primary" ] || { echo "migrate-mongo-auth: mongo did not become writable primary within 120s" >&2; exit 1; }
echo "migrate-mongo-auth: mongo is writable primary; applying users"
"${COMPOSE[@]}" exec -T \
  -e MONGO_ROOT_PASSWORD -e MONGO_APP_PASSWORD -e MONGO_ROOT_PASSWORD_PREVIOUS \
  mongo mongosh --quiet --eval '
const rootPw = process.env.MONGO_ROOT_PASSWORD;
const prevRootPw = process.env.MONGO_ROOT_PASSWORD_PREVIOUS || "";
const appPw = process.env.MONGO_APP_PASSWORD;
const admin = db.getSiblingDB("admin");
function tryAuth(pwd) {
  if (!pwd) return false;
  try { return admin.auth("root", pwd) === 1; } catch (e) { return false; }
}
// Authenticate BEFORE changing anything when users may already exist:
// previous password first (rotation), then the current .env password
// (idempotent re-run / already rotated). Neither working is fine only
// on a pre-auth volume, where the localhost exception lets us create
// the first users; that case is distinguished by createUser succeeding.
let authenticated = false;
if (prevRootPw && prevRootPw !== rootPw) authenticated = tryAuth(prevRootPw);
if (!authenticated) authenticated = tryAuth(rootPw);
function upsert(dbName, user, pwd, roles) {
  const d = db.getSiblingDB(dbName);
  try { d.createUser({ user, pwd, roles }); print("created " + user); }
  catch (e) {
    if (e.code === 51003 || /already exists/.test(String(e))) {
      d.updateUser(user, { pwd, roles }); print("updated " + user);
    } else if (e.code === 18 || e.code === 13) {
      print("migrate-mongo-auth: authentication failed. If rotating the root password, set MONGO_ROOT_PASSWORD_PREVIOUS to the OLD root password in .env and re-run (see README). No data was changed.");
      quit(1);
    } else throw e;
  }
}
upsert("admin", "root", rootPw, [{ role: "root", db: "admin" }]);
upsert("agentflow", "agentflow", appPw, [{ role: "readWrite", db: "agentflow" }]);
if (!tryAuth(rootPw)) { print("root login FAILED"); quit(1); }
if (db.getSiblingDB("agentflow").auth("agentflow", appPw) !== 1) { print("app login FAILED"); quit(1); }
print("migrate-mongo-auth: root and app users verified");
'
echo "migrate-mongo-auth: done — now run: docker compose up --build"
if [ -n "$MONGO_ROOT_PASSWORD_PREVIOUS" ]; then
  echo "migrate-mongo-auth: rotation verified — remove MONGO_ROOT_PASSWORD_PREVIOUS from $ENV_FILE"
fi
