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
#
# Break-glass (root password lost): set a NEW MONGO_ROOT_PASSWORD in .env
# and run with --break-glass. This is the ONLY recovery path: the script
# stops the stack, refuses to proceed while any other running container
# mounts the existing mongo-data volume, recreates the SAME Compose mongo
# service on the SAME volume temporarily without --auth/--keyFile and with
# no published port, resets/verifies the users, then recreates the normal
# authenticated mongo service and verifies logins + unauthenticated
# refusal. Never run a standalone mongod against the volume, and never
# delete/recreate the volume.
# Usage: bash scripts/migrate-mongo-auth.sh [--env-file PATH] [--break-glass]
set -euo pipefail
cd "$(dirname "$0")/.."
# Public-safe diagnostics: CI logs may be unavailable, so failures also
# surface as GitHub Actions annotations. Output is sanitized first —
# known secret values, credentialed URIs and long hex tokens never print.
sanitize() {
  local text="$1" secret
  for secret in "${MONGO_ROOT_PASSWORD:-}" "${MONGO_APP_PASSWORD:-}" "${MONGO_ROOT_PASSWORD_PREVIOUS:-}"; do
    [ -n "$secret" ] || continue
    text="${text//$secret/[redacted]}"
    # Also redact the Compose-escaped ($$) spelling as written in .env.
    local escaped="${secret//\$/\$\$}"
    [ "$escaped" != "$secret" ] && text="${text//$escaped/[redacted]}"
  done
  printf '%s' "$text" | sed -E \
    -e 's#(mongodb(\+srv)?://)[^/@[:space:]]+@#\1[redacted]@#g' \
    -e 's/((password|passwd|pwd|secret|token)[=: ]+)[^[:space:],}]+/\1[redacted]/gi' \
    -e 's/[0-9a-fA-F]{32,}/[redacted]/g'
}
annotate() { # annotate <level> <step> <detail>
  local msg
  msg="$(sanitize "$3")"
  msg="${msg//'%'/%25}"; msg="${msg//$'\r'/%0D}"; msg="${msg//$'\n'/%0A}"
  echo "::$1 title=migrate-mongo-auth::$2: $msg"
}
ENV_FILE=".env"
BREAK_GLASS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:?--env-file needs a path}"; shift 2 ;;
    --break-glass) BREAK_GLASS=1; shift ;;
    *) annotate error "arguments" "unknown argument: $1 (usage: [--env-file PATH] [--break-glass])"; exit 1 ;;
  esac
done
[ -f "$ENV_FILE" ] || { annotate error "env file" "$ENV_FILE missing — run: bash scripts/init-env.sh"; exit 1; }
# Compose .env interpolation treats $$ as an escaped literal $ (the
# documented way to write a $ in a password); the running services
# therefore receive ONE $. This script reads the file directly, so it
# must apply exactly that unescape — and nothing else: a single $ and
# every other character pass through untouched, so no general
# substitution can corrupt reserved characters (% @ : / # ...).
# Left-to-right, non-overlapping: $$ -> $, $$$$ -> $$, $$$ -> $$.
unescape_compose_dollars() {
  local v="$1" out=""
  while [ -n "$v" ]; do
    case "$v" in
      '$$'*) out+='$'; v="${v:2}" ;;
      *) out+="${v:0:1}"; v="${v:1}" ;;
    esac
  done
  printf '%s' "$out"
}
get() { unescape_compose_dollars "$(grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"; }
export MONGO_ROOT_PASSWORD="$(get MONGO_ROOT_PASSWORD)"
export MONGO_APP_PASSWORD="$(get MONGO_APP_PASSWORD)"
export MONGO_ROOT_PASSWORD_PREVIOUS="$(get MONGO_ROOT_PASSWORD_PREVIOUS)"
[ -n "$MONGO_ROOT_PASSWORD" ] && [ -n "$MONGO_APP_PASSWORD" ] || {
  annotate error "env secrets" "MONGO_ROOT_PASSWORD/MONGO_APP_PASSWORD missing in $ENV_FILE — run: bash scripts/init-env.sh"; exit 1; }
COMPOSE=(docker compose --env-file "$ENV_FILE")
[ -n "${COMPOSE_SMOKE_PROJECT:-}" ] && COMPOSE+=(--project-name "$COMPOSE_SMOKE_PROJECT")

# --- Volume exclusivity ---------------------------------------------------
# Two mongod processes must never open the same data volume: the normal
# Compose mongo service and any standalone/temporary mongod would corrupt
# or lock each other out. Resolve the EXISTING mongo-data volume (from the
# mongo container's mounts, else Compose volume labels) and refuse to
# start while a foreign running container mounts it.
MONGO_CONTAINER_ID=""
MONGO_VOLUME=""
resolve_mongo_volume() {
  local cid="" project=""
  cid="$("${COMPOSE[@]}" ps -aq mongo 2>/dev/null | head -1 || true)"
  if [ -n "$cid" ]; then
    MONGO_CONTAINER_ID="$(docker inspect --format '{{.Id}}' "$cid" 2>/dev/null || printf '%s' "$cid")"
    MONGO_VOLUME="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data/db"}}{{.Name}}{{end}}{{end}}' "$cid" 2>/dev/null || true)"
  fi
  if [ -z "$MONGO_VOLUME" ]; then
    project="${COMPOSE_SMOKE_PROJECT:-${COMPOSE_PROJECT_NAME:-}}"
    if [ -z "$project" ]; then
      project="$("${COMPOSE[@]}" config --format json 2>/dev/null \
        | sed -n 's/^[[:space:]]*"name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1 || true)"
    fi
    if [ -n "$project" ]; then
      MONGO_VOLUME="$(docker volume ls -q \
        --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.volume=mongo-data" 2>/dev/null | head -1 || true)"
      [ -n "$MONGO_VOLUME" ] || MONGO_VOLUME="${project}_mongo-data"
    fi
  fi
}
# assert_no_volume_holders [allowed-container-id]
# Fails if a running container other than the allowed one mounts the
# volume. A not-yet-existing volume has no holders (normal first boot).
assert_no_volume_holders() {
  local allowed="${1:-}" holder holders
  [ -n "$MONGO_VOLUME" ] || return 0
  docker volume inspect "$MONGO_VOLUME" >/dev/null 2>&1 || return 0
  holders="$(docker ps -q --no-trunc --filter "volume=$MONGO_VOLUME" 2>/dev/null || true)"
  for holder in $holders; do
    if [ "$holder" != "$allowed" ]; then
      annotate error "volume in use" "running container $holder already mounts volume $MONGO_VOLUME; stop it first — two mongod processes must never share the data volume. No data was changed."
      return 1
    fi
  done
}

# Wait for a writable PRIMARY, not just hello: user writes fail with
# NotWritablePrimary while an election is in flight after a restart.
# Failure classification: a certain authentication failure stops
# immediately (retrying credentials cannot help); connection failure /
# election / not-ready keeps waiting until the deadline. stderr is
# captured and surfaced sanitized, never discarded wholesale.
is_auth_failure() { # is_auth_failure <text>
  case "$1" in
    *[Aa]uthentication\ failed*|*[Aa]uth\ failed*|*Unauthorized*|*unauthorized*|*"code: 18"*|*AuthenticationFailed*)
      return 0 ;;
    *) return 1 ;;
  esac
}
wait_primary() { # wait_primary <compose command...>
  local -a c=("$@")
  local i probe_out probe_err last_detail="no response"
  for i in $(seq 1 60); do
    probe_out="$("${c[@]}" exec -T mongo mongosh --quiet --eval 'db.hello().isWritablePrimary' 2>&1)"
    if [ "$(printf '%s' "$probe_out" | tail -1 | tr -d '[:space:]')" = "true" ]; then
      return 0
    fi
    probe_err="$(printf '%s' "$probe_out" | tail -3)"
    if is_auth_failure "$probe_err"; then
      annotate error "mongo authentication" "authentication failed while waiting for PRIMARY — check MONGO_ROOT_PASSWORD in $ENV_FILE (rotation: set MONGO_ROOT_PASSWORD_PREVIOUS to the old password; lost root: --break-glass). No data was changed. Detail: $(printf '%s' "$probe_err" | tail -1)"
      return 1
    fi
    last_detail="$(sanitize "$probe_err" | tail -1)"
    sleep 2
  done
  annotate error "writable primary" "mongo did not become writable primary within 120s (last probe: $last_detail); ps: $("${c[@]}" ps -a mongo 2>&1 | tail -5); logs: $("${c[@]}" logs --tail 20 mongo 2>&1 | tail -20)"
  return 1
}

apply_users() { # apply_users <compose command...>
  local -a c=("$@")
  local eval_out
  echo "migrate-mongo-auth: mongo is writable primary; applying users"
  if ! eval_out="$("${c[@]}" exec -T \
    -e MONGO_ROOT_PASSWORD -e MONGO_APP_PASSWORD -e MONGO_ROOT_PASSWORD_PREVIOUS \
    mongo mongosh --quiet --eval '
const rootPw = process.env.MONGO_ROOT_PASSWORD;
const prevRootPw = process.env.MONGO_ROOT_PASSWORD_PREVIOUS || "";
const appPw = process.env.MONGO_APP_PASSWORD;
const admin = db.getSiblingDB("admin");
// mongosh db.auth() success shape differs by version: legacy shells
// return the number 1, current mongosh (mongo:7 image) returns
// { ok: 1 }. Checking `=== 1` alone reported "root login FAILED"
// after a SUCCESSFUL login (migration-smoke CI). Accept both shapes
// and verify the authenticated identity via connectionStatus.
let lastAuthDetail = "not attempted";
function tryAuth(pwd, user, authDb) {
  user = user || "root"; authDb = authDb || "admin";
  if (!pwd) { lastAuthDetail = "empty password for " + user + "@" + authDb; return false; }
  try {
    const r = db.getSiblingDB(authDb).auth(user, pwd);
    const ok = r === 1 || (r !== null && typeof r === "object" && r.ok === 1);
    lastAuthDetail = "auth(" + user + "@" + authDb + ") returned " +
      (r === null ? "null" : typeof r) +
      (r !== null && typeof r === "object" ? " ok=" + r.ok : " value=" + r);
    if (!ok) return false;
    try {
      const cs = admin.runCommand({ connectionStatus: 1 });
      const users = (cs.authInfo && cs.authInfo.authenticatedUsers) || [];
      lastAuthDetail += "; connectionStatus users=" +
        users.map(function (u) { return u.user + "@" + u.db; }).join(",");
      return users.some(function (u) { return u.user === user && u.db === authDb; });
    } catch (e) {
      lastAuthDetail += "; connectionStatus error code=" + (e.code || "") +
        " codeName=" + (e.codeName || "") + " name=" + (e.name || "");
      return true; // auth itself succeeded; identity probe is diagnostic
    }
  } catch (e) {
    lastAuthDetail = "auth(" + user + "@" + authDb + ") threw code=" + (e.code || "") +
      " codeName=" + (e.codeName || "") + " name=" + (e.name || "");
    return false;
  }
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
// Creating the first user via the localhost exception does NOT
// authenticate this connection, and the exception ends the moment
// that user exists — without this explicit auth the app-user upsert
// below fails Unauthorized on every pre-auth volume. Authenticate as
// the just-created/rotated root before touching the app database.
if (!tryAuth(rootPw)) { print("root login FAILED after root upsert (" + lastAuthDetail + ")"); quit(1); }
upsert("agentflow", "agentflow", appPw, [{ role: "readWrite", db: "agentflow" }]);
if (!tryAuth(rootPw)) { print("root login FAILED (" + lastAuthDetail + ")"); quit(1); }
if (!tryAuth(appPw, "agentflow", "agentflow")) { print("app login FAILED (" + lastAuthDetail + ")"); quit(1); }
print("migrate-mongo-auth: root and app users verified");
' 2>&1)"; then
    annotate error "apply users" "$(printf '%s' "$eval_out" | tail -20)"
    printf '%s\n' "$(sanitize "$eval_out")" >&2
    return 1
  fi
  printf '%s\n' "$(sanitize "$eval_out")"
}

# --- Break-glass: the single lost-root recovery path ----------------------
BG_COMPOSE=()
BG_OVERRIDE=""
BREAK_GLASS_ACTIVE=""
restore_normal_mongo() {
  [ -n "$BREAK_GLASS_ACTIVE" ] || return 0
  echo "migrate-mongo-auth: restoring normal authenticated mongo service"
  "${BG_COMPOSE[@]}" stop mongo >/dev/null 2>&1 || true
  # The no-auth mongod is stopped now; anything still holding the volume
  # is foreign and must not race the normal service either.
  if ! assert_no_volume_holders; then BREAK_GLASS_ACTIVE=""; return 1; fi
  local up_out
  if ! up_out="$("${COMPOSE[@]}" up -d --force-recreate --no-deps mongo 2>&1)"; then
    annotate error "restore mongo" "$(printf '%s' "$up_out" | tail -15)"
    BREAK_GLASS_ACTIVE=""; return 1
  fi
  # From here the running mongod is the authenticated one (or failing to
  # start as such) — never leave the no-auth temporary running, and do
  # not retry restore from the EXIT trap.
  BREAK_GLASS_ACTIVE=""
  wait_primary "${COMPOSE[@]}" || return 1
  apply_users "${COMPOSE[@]}" || return 1
  if "${COMPOSE[@]}" exec -T mongo mongosh --quiet agentflow \
      --eval 'db.break_glass_probe.countDocuments({})' >/dev/null 2>&1; then
    annotate error "restore mongo" "unauthenticated read succeeded after restoring the normal mongo service — authentication is NOT back on; investigate before starting the stack"
    return 1
  fi
  echo "migrate-mongo-auth: normal authenticated mongo restored; unauthenticated access refused"
}
cleanup_break_glass() {
  local status=$?
  if [ -n "$BREAK_GLASS_ACTIVE" ]; then
    restore_normal_mongo || true
  fi
  [ -n "$BG_OVERRIDE" ] && rm -f "$BG_OVERRIDE"
  exit "$status"
}
run_break_glass() {
  # The normal service needs its keyfile to come back; check BEFORE
  # stopping anything (a custom COMPOSE_FILE may mount it elsewhere).
  if [ -z "${COMPOSE_FILE:-}" ] && [ ! -f .secrets/mongo-keyfile ]; then
    annotate error "break-glass keyfile" ".secrets/mongo-keyfile missing — run: bash scripts/init-env.sh first, so the normal authenticated mongo service can be restored. Nothing was stopped."
    return 1
  fi
  resolve_mongo_volume
  if [ -z "$MONGO_VOLUME" ] || ! docker volume inspect "$MONGO_VOLUME" >/dev/null 2>&1; then
    annotate error "break-glass volume" "existing mongo-data volume not found; refusing to create an alternate volume or start with empty data. Nothing was changed."
    return 1
  fi
  echo "migrate-mongo-auth: break-glass — stopping stack before touching volume $MONGO_VOLUME"
  "${COMPOSE[@]}" stop api mongo-init >/dev/null 2>&1 || true
  "${COMPOSE[@]}" stop mongo >/dev/null 2>&1 || true
  # Authoritative exclusivity check: after stopping our stack, NO running
  # container may mount the volume. A standalone mongod left running
  # against it aborts recovery here instead of racing it.
  assert_no_volume_holders || return 1
  BG_OVERRIDE="$(mktemp)"
  # Same service, same volume, same replica set — only auth/keyFile and
  # the published port are removed, so the temporary mongod is reachable
  # solely via `docker compose exec` from this host.
  cat > "$BG_OVERRIDE" <<'EOF'
services:
  mongo:
    entrypoint: ["docker-entrypoint.sh"]
    command: ["--replSet", "rs0", "--bind_ip_all"]
    ports: !override []
EOF
  BG_COMPOSE=(docker compose --env-file "$ENV_FILE")
  [ -n "${COMPOSE_SMOKE_PROJECT:-}" ] && BG_COMPOSE+=(--project-name "$COMPOSE_SMOKE_PROJECT")
  if [ -n "${COMPOSE_FILE:-}" ]; then
    local -a compose_files=()
    IFS=':' read -ra compose_files <<< "$COMPOSE_FILE"
    local f
    for f in "${compose_files[@]}"; do BG_COMPOSE+=(-f "$f"); done
  else
    BG_COMPOSE+=(-f docker-compose.yml)
  fi
  BG_COMPOSE+=(-f "$BG_OVERRIDE")
  trap cleanup_break_glass EXIT
  BREAK_GLASS_ACTIVE=1
  echo "migrate-mongo-auth: starting the same Compose mongo service temporarily without auth (no published port) on volume $MONGO_VOLUME"
  local up_out
  if ! up_out="$("${BG_COMPOSE[@]}" up -d --force-recreate --no-deps mongo 2>&1)"; then
    annotate error "break-glass up mongo" "$(printf '%s' "$up_out" | tail -15)"
    return 1
  fi
  wait_primary "${BG_COMPOSE[@]}" || return 1
  apply_users "${BG_COMPOSE[@]}" || return 1
  restore_normal_mongo || return 1
  trap - EXIT
  rm -f "$BG_OVERRIDE"; BG_OVERRIDE=""
  echo "migrate-mongo-auth: break-glass complete — now run: docker compose up --build"
}

if [ -n "$BREAK_GLASS" ]; then
  run_break_glass
  exit 0
fi

# Normal migration/rotation: refuse to race a foreign mongod that already
# holds the volume (e.g. a manually started standalone container).
resolve_mongo_volume
assert_no_volume_holders "$MONGO_CONTAINER_ID" || exit 1
# Ensure a mongo container is running (old stack, or new stack failing auth).
# --no-recreate first: during root rotation the changed MONGO_ROOT_PASSWORD
# in .env would otherwise recreate the container and force a replica-set
# election mid-migration. Fall back to a plain up when no container exists.
echo "migrate-mongo-auth: ensuring mongo container is running"
if ! up_out="$("${COMPOSE[@]}" up -d --no-recreate mongo 2>&1)"; then
  if ! up_out="$("${COMPOSE[@]}" up -d mongo 2>&1)"; then
    annotate warning "compose up mongo" "$(printf '%s' "$up_out" | tail -15)"
  fi
fi
wait_primary "${COMPOSE[@]}" || exit 1
apply_users "${COMPOSE[@]}" || exit 1
echo "migrate-mongo-auth: done — now run: docker compose up --build"
if [ -n "$MONGO_ROOT_PASSWORD_PREVIOUS" ]; then
  echo "migrate-mongo-auth: rotation verified — remove MONGO_ROOT_PASSWORD_PREVIOUS from $ENV_FILE"
fi
