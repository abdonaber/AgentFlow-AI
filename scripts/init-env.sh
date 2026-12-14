#!/usr/bin/env bash
# Generate local secrets into .env (600) and .secrets/mongo-keyfile (400).
# Idempotent: never overwrites a non-empty, non-placeholder value, never
# prints secret values (names only). Safe to re-run.
# Usage: bash scripts/init-env.sh [--output PATH] [--secrets-dir PATH]
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
OUTPUT=".env"; SECRETS_DIR=".secrets"
while [ $# -gt 0 ]; do
  case "$1" in
    --output) OUTPUT="$2"; shift 2;;
    --secrets-dir) SECRETS_DIR="$2"; shift 2;;
    *) echo "init-env: unknown argument: $1" >&2; exit 2;;
  esac
done
# Exact shipped placeholder values only. Substring matching here once
# replaced a valid operator secret that merely contained e.g. "secret",
# silently breaking webhook decryption — a real secret is never rotated
# by this script just for containing a word.
PLACEHOLDERS="dev-only-change-me dev-only-refresh-change-me change-me changeme placeholder example secret password change-me-generate-a-long-random-secret change-me-generate-another-long-random-secret dev-only-secret-change-me-32-chars-minimum dev-only-refresh-secret-32-chars-minimum ci-only-fake-jwt-secret-32-chars-minimum ci-only-fake-refresh-secret-32-chars-min"
is_placeholder() {
  local v="$1" p
  [ -z "$v" ] && return 0
  for p in $PLACEHOLDERS; do [ "$v" = "$p" ] && return 0; done
  return 1
}
gen() { openssl rand -hex 32; }
touch "$OUTPUT"; chmod 600 "$OUTPUT"
declare -A VALS=()
while IFS='=' read -r k v || [ -n "$k" ]; do
  case "$k" in ''|'#'*) continue;; esac
  VALS["$k"]="$v"
done < "$OUTPUT"
SECRETS="JWT_SECRET JWT_REFRESH_SECRET TRIGGER_SECRET_ENCRYPTION_KEY MONGO_ROOT_PASSWORD MONGO_APP_PASSWORD REDIS_PASSWORD"
generated=""
for k in $SECRETS; do
  if is_placeholder "${VALS[$k]:-}"; then
    while :; do
      v="$(gen)"; dup=0
      for o in $SECRETS; do [ "${VALS[$o]:-}" = "$v" ] && dup=1; done
      [ "$dup" = 0 ] && break
    done
    VALS["$k"]="$v"; generated="$generated $k"
  fi
done
uri_encode() { # percent-encode a password for URI userinfo
  local s="$1" out="" c i
  for ((i=0;i<${#s};i++)); do c="${s:i:1}"
    case "$c" in [A-Za-z0-9._~-]) out+="$c";; *) printf -v c '%%%02X' "'$c"; out+="$c";; esac
  done; printf '%s' "$out"
}
# Host URIs for `bun run dev` against the compose data stores.
if is_placeholder "${VALS[MONGODB_URI]:-}" || [ "${VALS[MONGODB_URI]:-}" = "mongodb://localhost:27017/agentflow" ]; then
  VALS[MONGODB_URI]="mongodb://agentflow:$(uri_encode "${VALS[MONGO_APP_PASSWORD]}")@127.0.0.1:${AGENTFLOW_MONGO_PORT:-27017}/agentflow?authSource=agentflow&replicaSet=rs0"
fi
if is_placeholder "${VALS[REDIS_URL]:-}" || [ "${VALS[REDIS_URL]:-}" = "redis://localhost:6379" ]; then
  VALS[REDIS_URL]="redis://:$(uri_encode "${VALS[REDIS_PASSWORD]}")@127.0.0.1:${AGENTFLOW_REDIS_PORT:-6379}"
fi
TMP="$(mktemp "$(dirname "$OUTPUT")/.env.tmp.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
seen=""
while IFS= read -r line || [ -n "$line" ]; do
  k="${line%%=*}"
  if [ "$k" != "$line" ] && [ -n "${VALS[$k]:-}" ]; then
    printf '%s=%s\n' "$k" "${VALS[$k]}" >> "$TMP"; seen="$seen $k"
  else
    printf '%s\n' "$line" >> "$TMP"
  fi
done < "$OUTPUT"
for k in $SECRETS MONGODB_URI REDIS_URL; do
  case " $seen " in *" $k "*) ;; *) printf '%s=%s\n' "$k" "${VALS[$k]}" >> "$TMP";; esac
done
chmod 600 "$TMP"; mv "$TMP" "$OUTPUT"; trap - EXIT
mkdir -p "$SECRETS_DIR"; chmod 700 "$SECRETS_DIR"
if [ ! -s "$SECRETS_DIR/mongo-keyfile" ]; then
  openssl rand -hex 64 > "$SECRETS_DIR/mongo-keyfile"
  generated="$generated mongo-keyfile"
fi
chmod 400 "$SECRETS_DIR/mongo-keyfile"
if command -v docker >/dev/null 2>&1; then
  if docker volume ls --format '{{.Name}}' 2>/dev/null | grep -q 'mongo-data$'; then
    echo "init-env: WARNING existing mongo-data volume detected. If it predates MongoDB auth, run: bash scripts/migrate-mongo-auth.sh (see README). Data is never deleted by this script."
  fi
fi
echo "init-env: $OUTPUT ready (600); generated:${generated:- none (all existing values kept)}"
