#!/usr/bin/env bash
# Writes .env: the parts to run and a password for each. Run it again to change
# the parts; passwords that exist are kept, because the stores already use them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
umask 077
env_file="${ENV_FILE:-$PWD/.env}"

parts="${*:-metrics}"
for part in $parts; do
  case "$part" in
    metrics | logs | traces | containers | node | digest) ;;
    *)
      echo "init: unknown part '$part' (metrics logs traces containers node digest)" >&2
      exit 2
      ;;
  esac
done
has() { [[ " $parts " == *" $1 "* ]]; }
if has containers && ! has logs; then echo "init: containers needs logs" >&2; exit 2; fi
if has node && ! has metrics; then echo "init: node needs metrics" >&2; exit 2; fi

touch "$env_file"
set_value() {
  local tmp
  tmp="$(mktemp "$env_file.XXXXXX")"
  grep -v "^$1=" "$env_file" >"$tmp" || true
  printf '%s=%s\n' "$1" "$2" >>"$tmp"
  mv "$tmp" "$env_file"
}
secret() { grep -q "^$1=." "$env_file" || set_value "$1" "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"; }

set_value COMPOSE_PROFILES "${parts// /,}"
set_value LOGS_EXPORTER "$(has logs && echo otlp_http/logstash || echo nop)"
set_value TRACES_EXPORTER "$(has traces && echo otlp_http/phoenix || echo nop)"
if has digest; then grep -q "^DIGEST_TENANT=." "$env_file" || set_value DIGEST_TENANT default; else set_value DIGEST_TENANT ""; fi
for name in OTLP_TOKEN GRAFANA_PASSWORD ELASTIC_PASSWORD KIBANA_PASSWORD KIBANA_ENCRYPTION_KEY \
  LOGS_WRITER_PASSWORD LOGS_READER_PASSWORD LOGS_INTAKE_PASSWORD \
  PHOENIX_PASSWORD PHOENIX_SECRET PHOENIX_ADMIN_SECRET; do
  secret "$name"
done
echo "init: wrote $env_file for: $parts"
