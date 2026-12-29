#!/usr/bin/env bash
# Prepares a release on the current branch: sets the version, then proves it.
# It does not commit, tag or push. docs/DEVELOPMENT.md has the steps after it.
#
#   scripts/release.sh <version>
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:-}"
version="${version#v}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "usage: scripts/release.sh <version>, such as 1.2.0 or 1.2.0-beta.1" >&2
  exit 2
fi
if git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
  echo "release: the tag v$version exists already" >&2
  exit 1
fi
if ! grep -qE "^## v${version//./\\.}( |$)" CHANGELOG.md; then
  echo "release: CHANGELOG.md has no section '## v$version'" >&2
  exit 1
fi

echo "$version" >VERSION
for file in package.json .claude-plugin/plugin.json; do
  node -e '
    const fs = require("node:fs")
    const [file, version] = process.argv.slice(1)
    const json = { ...JSON.parse(fs.readFileSync(file, "utf8")), version }
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n")
  ' "$file" "$version"
done

node scripts/check-hooks.mjs
npm run check
docker build -t observe-ai:local .
OBSERVE_AI_IMAGE=observe-ai:local node stack/smoke.mjs
echo "release: v$version is ready to commit"
