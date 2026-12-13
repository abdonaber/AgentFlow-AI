#!/usr/bin/env bash
# Copy the read-only mounted keyfile to a tmpfs path with the ownership
# and permissions mongod requires (400, uid 999), then hand over to the
# image entrypoint so MONGO_INITDB_* first-boot logic still runs.
set -euo pipefail
SRC="${MONGO_KEYFILE_SRC:-/run/secrets/mongo-keyfile}"
DST="/tmp/mongo-keyfile"
if [ ! -s "$SRC" ]; then
  echo "mongo-entrypoint: keyfile missing at $SRC — run: bash scripts/init-env.sh" >&2
  exit 1
fi
cp "$SRC" "$DST"
chown 999:999 "$DST" 2>/dev/null || true
chmod 400 "$DST"
exec docker-entrypoint.sh "$@"
