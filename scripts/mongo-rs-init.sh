#!/usr/bin/env bash
# Idempotently initialise the single-node MongoDB replica set used by
# docker-compose, then wait until the node is actually PRIMARY.
#
# Safe on every `docker compose up`, including restarts against an existing
# data volume:
#   - no replica-set config yet  -> rs.initiate() once
#   - config exists, node not yet primary -> just wait for the election
#   - config exists with a stale member host (e.g. initiated manually as
#     localhost) -> forced reconfig to the compose service name, data kept
#   - already primary -> succeed immediately
# Exit 0 only after db.hello() reports isWritablePrimary; a bare ping is
# never treated as readiness.
#
# Failure classification (never wait out the full timeout on a certain
# failure, never hide the diagnostic):
#   - Authentication failure (wrong/lost root password, or a pre-auth
#     volume): mongosh reports it on stderr — captured, sanitized and
#     surfaced immediately with exit 1, pointing at the migration
#     script. Retrying cannot fix credentials.
#   - Connection failure / mongod still starting / election in flight:
#     keep waiting until MONGO_INIT_TIMEOUT_SECONDS, then fail with
#     the last sanitized probe detail.
# Passwords travel via environment/argv to mongosh only and are redacted
# from every printed diagnostic (literal and $$-escaped spellings).
set -uo pipefail

MONGO_HOST="${MONGO_HOST:-mongo}"
MONGO_PORT="${MONGO_PORT:-27017}"
REPLICA_SET="${MONGO_REPLICA_SET:-rs0}"
MEMBER_HOST="${MONGO_MEMBER_HOST:-$MONGO_HOST:$MONGO_PORT}"
TIMEOUT="${MONGO_INIT_TIMEOUT_SECONDS:-180}"
POLL="${MONGO_INIT_POLL_SECONDS:-2}"

sanitize() {
  local text="$1" secret
  for secret in "${MONGO_ROOT_PASSWORD:-}" "${MONGO_APP_PASSWORD:-}"; do
    [ -n "$secret" ] || continue
    text="${text//$secret/[redacted]}"
    local escaped="${secret//\$/\$\$}"
    [ "$escaped" != "$secret" ] && text="${text//$escaped/[redacted]}"
  done
  printf '%s' "$text" | sed -E \
    -e 's#(mongodb(\+srv)?://)[^/@[:space:]]+@#\1[redacted]@#g' \
    -e 's/((password|passwd|pwd|secret|token)[=: ]+)[^[:space:],}]+/\1[redacted]/gi' \
    -e 's/[0-9a-fA-F]{32,}/[redacted]/g'
}
is_auth_failure() { # is_auth_failure <text>
  case "$1" in
    *[Aa]uthentication\ failed*|*[Aa]uth\ failed*|*Unauthorized*|*unauthorized*|*"code: 18"*|*"codeName: 'AuthenticationFailed'"*|*AuthenticationFailed*)
      return 0 ;;
    *) return 1 ;;
  esac
}

# One probe per iteration. Prints exactly one token line:
#   PRIMARY | INITIATED ... | RECONFIGURED ... | WAITING ... | ERROR ...
# Connection/auth failures make mongosh exit non-zero with the reason on
# stderr; the shell loop classifies stderr instead of discarding it.
read -r -d '' PROBE_JS <<EOF || true
const memberHost = "$MEMBER_HOST";
const replicaSet = "$REPLICA_SET";
try {
  const hello = db.hello();
  if (hello.isWritablePrimary) { print("PRIMARY"); quit(0); }
  let conf = null;
  try { conf = rs.conf(); } catch (e) { conf = null; }
  if (!conf) {
    // Fresh volume: no config has ever been received.
    const r = rs.initiate({ _id: replicaSet, members: [{ _id: 0, host: memberHost }] });
    print("INITIATED " + JSON.stringify(r));
    quit(0);
  }
  if (conf._id !== replicaSet) {
    print("ERROR existing replica set is '" + conf._id + "', expected '" + replicaSet + "'");
    quit(0);
  }
  const member = conf.members && conf.members[0];
  if (member && member.host !== memberHost) {
    // Existing data, stale host name: rename the member in place.
    conf.members[0].host = memberHost;
    conf.version = (conf.version || 1) + 1;
    const r = rs.reconfig(conf, { force: true });
    print("RECONFIGURED " + JSON.stringify(r));
    quit(0);
  }
  print("WAITING myState=" + rs.status().myState);
  quit(0);
} catch (e) {
  // Includes "already initialized" races; the next probe re-reads state.
  print("ERROR " + e);
  quit(0);
}
EOF

ERR_FILE="$(mktemp)"
trap 'rm -f "$ERR_FILE"' EXIT
deadline=$((SECONDS + TIMEOUT))
attempt=0
last_detail="no response"
while :; do
  attempt=$((attempt + 1))
  output="$(mongosh --quiet --host "$MONGO_HOST" --port "$MONGO_PORT" -u root -p "${MONGO_ROOT_PASSWORD:-}" --authenticationDatabase admin --eval "$PROBE_JS" 2>"$ERR_FILE" | tail -n 1)"
  probe_err="$(tail -n 3 "$ERR_FILE")"
  # Certain authentication failure: stop NOW (attempt 1), do not burn
  # the whole timeout retrying credentials that cannot start working.
  if is_auth_failure "$output" || is_auth_failure "$probe_err"; then
    echo "::error title=mongo-rs-init::MongoDB authentication failed (root login rejected). If this volume predates auth or the root password rotated, run: bash scripts/migrate-mongo-auth.sh (data is preserved; never down -v). Detail: $(sanitize "${probe_err:-$output}" | tail -n 1)" >&2
    exit 1
  fi
  case "$output" in
    PRIMARY)
      # Sync the least-privilege app user (idempotent). The app
      # password travels via environment exactly as configured —
      # spaces and reserved characters are part of the credential.
      if ! sync_err="$(mongosh --quiet --host "$MONGO_HOST" --port "$MONGO_PORT" -u root -p "${MONGO_ROOT_PASSWORD:-}" --authenticationDatabase admin --eval '
        const d = db.getSiblingDB("agentflow");
        try { d.createUser({user:"agentflow",pwd:process.env.MONGO_APP_PASSWORD,roles:[{role:"readWrite",db:"agentflow"}]}); }
        catch(e){ if(e.code===51003||/already exists/.test(String(e))) d.updateUser("agentflow",{pwd:process.env.MONGO_APP_PASSWORD,roles:[{role:"readWrite",db:"agentflow"}]}); else throw e; }' 2>&1 >/dev/null)"; then
        if is_auth_failure "$sync_err"; then
          echo "::error title=mongo-rs-init::MongoDB authentication failed while syncing the app user. Run: bash scripts/migrate-mongo-auth.sh (data is preserved; never down -v). Detail: $(sanitize "$sync_err" | tail -n 1)" >&2
        else
          echo "::error title=mongo-rs-init::app user sync failed: $(sanitize "$sync_err" | tail -n 3)" >&2
        fi
        exit 1
      fi
      echo "mongo-rs-init: replica set '$REPLICA_SET' PRIMARY at $MEMBER_HOST (attempt $attempt), app user synced"
      exit 0
      ;;
    INITIATED*|RECONFIGURED*)
      echo "mongo-rs-init: $output — waiting for PRIMARY"
      last_detail="$output"
      ;;
    ERROR*)
      echo "mongo-rs-init: $(sanitize "$output") — retrying"
      last_detail="$(sanitize "$output")"
      ;;
    *)
      # No token: connection refused / mongod still starting. This is
      # temporary unavailability, not an auth verdict — keep waiting,
      # but keep the sanitized reason for the timeout diagnostic.
      last_detail="$(sanitize "${probe_err:-no response}" | tail -n 1)"
      echo "mongo-rs-init: waiting for mongod/replica set (attempt $attempt) [connection/not-ready: $last_detail]"
      ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error title=mongo-rs-init::replica set '$REPLICA_SET' did not reach PRIMARY within ${TIMEOUT}s (last probe: $last_detail)" >&2
    exit 1
  fi
  sleep "$POLL"
done
