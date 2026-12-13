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
# never treated as readiness. No real secrets involved (local stack only).
set -uo pipefail

MONGO_HOST="${MONGO_HOST:-mongo}"
MONGO_PORT="${MONGO_PORT:-27017}"
REPLICA_SET="${MONGO_REPLICA_SET:-rs0}"
MEMBER_HOST="${MONGO_MEMBER_HOST:-$MONGO_HOST:$MONGO_PORT}"
TIMEOUT="${MONGO_INIT_TIMEOUT_SECONDS:-180}"
POLL="${MONGO_INIT_POLL_SECONDS:-2}"

# One probe per iteration. Prints exactly one token line:
#   PRIMARY | INITIATED ... | RECONFIGURED ... | WAITING ... | ERROR ...
# Connection failures make mongosh exit non-zero with no token; the shell
# loop treats that as WAITING (mongod still starting).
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

deadline=$((SECONDS + TIMEOUT))
attempt=0
while :; do
  attempt=$((attempt + 1))
  output="$(mongosh --quiet --host "$MONGO_HOST" --port "$MONGO_PORT" -u root -p "${MONGO_ROOT_PASSWORD:-}" --authenticationDatabase admin --eval "$PROBE_JS" 2>/dev/null | tail -n 1)"
  case "$output" in
    PRIMARY)
      # Sync the least-privilege app user (idempotent).
      mongosh --quiet --host "$MONGO_HOST" --port "$MONGO_PORT" -u root -p "${MONGO_ROOT_PASSWORD:-}" --authenticationDatabase admin --eval '
        const d = db.getSiblingDB("agentflow");
        try { d.createUser({user:"agentflow",pwd:process.env.MONGO_APP_PASSWORD,roles:[{role:"readWrite",db:"agentflow"}]}); }
        catch(e){ if(e.code===51003||/already exists/.test(String(e))) d.updateUser("agentflow",{pwd:process.env.MONGO_APP_PASSWORD,roles:[{role:"readWrite",db:"agentflow"}]}); else throw e; }' >/dev/null 2>&1 \
        || { echo "mongo-rs-init: app user sync failed" >&2; exit 1; }
      echo "mongo-rs-init: replica set '$REPLICA_SET' PRIMARY at $MEMBER_HOST (attempt $attempt), app user synced"
      exit 0
      ;;
    *Authentication*|*auth*failed*|*Unauthorized*)
      echo "::error title=mongo-rs-init::MongoDB authentication failed. If this volume predates auth, run: bash scripts/migrate-mongo-auth.sh (data is preserved; never down -v)" >&2
      exit 1
      ;;
    INITIATED*|RECONFIGURED*)
      echo "mongo-rs-init: $output — waiting for PRIMARY"
      ;;
    ERROR*)
      echo "mongo-rs-init: $output — retrying"
      ;;
    *)
      echo "mongo-rs-init: waiting for mongod/replica set (attempt $attempt) ${output:+[$output]}"
      ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error title=mongo-rs-init::replica set '$REPLICA_SET' did not reach PRIMARY within ${TIMEOUT}s (last probe: ${output:-no response})" >&2
    exit 1
  fi
  sleep "$POLL"
done
