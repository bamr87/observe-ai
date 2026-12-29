#!/usr/bin/env bash
# Rewrite upstream names (simple10/agents-observe) to this fork's names.
#
#   scripts/rebrand.sh                 rewrite every tracked file
#   scripts/rebrand.sh path [path…]    rewrite only these
#
# Idempotent. Run it again after bringing a change over from upstream
# (docs/UPSTREAM.md). Files that must keep upstream's names are listed in KEEP.
set -euo pipefail
cd "$(dirname "$0")/.."

KEEP='^(LICENSE|NOTICE|CHANGELOG\.md|docs/UPSTREAM\.md|docs/adr/|docs/MIGRATING\.md|scripts/rebrand\.sh|docs/assets/)'

if [ "$#" -gt 0 ]; then
  files=$(git ls-files -- "$@")
else
  files=$(git ls-files)
fi
files=$(printf '%s\n' "$files" | grep -Ev "$KEEP" || true)
[ -n "$files" ] || exit 0

printf '%s\n' "$files" | while IFS= read -r f; do
  [ -f "$f" ] && grep -Iq . "$f" || continue
  sed -i \
    -e 's#ghcr\.io/simple10/agents-observe#ghcr.io/bash-365/observe-ai#g' \
    -e 's#github\.com/simple10/agents-observe/issues#github.com/simple10/agents-observe@@KEEP@@/issues#g' \
    -e 's#simple10/agents-observe\([^@]\|$\)#bash-365/observe-ai\1#g' \
    -e 's#simple10-agents-observe#observe-ai#g' \
    -e 's#AGENTS_OBSERVE_#OBSERVE_AI_#g' \
    -e 's#Agents Observe#Observe AI#g' \
    -e 's#agents-observe\([^@]\|$\)#observe-ai\1#g' \
    -e 's#@@KEEP@@##g' \
    -e 's#\b4981\b#4990#g' \
    "$f"
done
