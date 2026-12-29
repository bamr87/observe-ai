#!/bin/sh
# One token per service, each with the least it needs. Kept once made.
set -eu
cd /app/server
make() {
  file="/tokens/$1"
  shift
  [ -s "$file" ] && return
  node --import tsx src/cli.ts token create "$@" >"$file.new"
  mv "$file.new" "$file"
}
umask 022
make monitor --role monitor --name prometheus

# DIGEST_TENANT is set when the digest runs. It is that tenant's client.
[ -n "${DIGEST_TENANT:-}" ] || exit 0
node --import tsx src/cli.ts tenant list | cut -f1 | grep -qx "$DIGEST_TENANT" ||
  node --import tsx src/cli.ts tenant create "$DIGEST_TENANT"
make digest-read --role viewer --name digest --tenant "$DIGEST_TENANT"
make digest-ingest --role ingest --name digest --tenant "$DIGEST_TENANT"
