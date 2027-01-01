#!/usr/bin/env bash
# Update only the standalone XE digest, preserving running relays and review.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
tag=$(git describe --tags --exact-match HEAD)
test -z "$(git status --porcelain)"
base="$HOME/.local/share/agents-observe"
vol=$(podman volume inspect observe-ai-review-data -f '{{.Mountpoint}}')
stamp=$(date +%Y%m%d-%H%M%S)
save="$base/rollback-digest-$stamp"
src="$vol/tenants/default/observe.db"
test -s "$base/digest-4990.db"
test -s "$base/xe/digest.py"
mkdir -m700 "$save"
cp -p "$base/xe/digest.py" "$save/"
if [[ -f "$base/xe/digest.html" ]]; then cp -p "$base/xe/digest.html" "$save/"; fi
podman unshare sqlite3 -readonly "$src" '.timeout 15000' ".backup '$vol/xe-before-$stamp.db'"
podman unshare chmod 600 "$vol/xe-before-$stamp.db"
test "$(podman unshare sqlite3 -readonly "$vol/xe-before-$stamp.db" 'pragma integrity_check')" = ok
restore() {
  echo "Restoring previous digest files from $save" >&2
  systemctl --user stop observe-digest.service
  install -m600 "$save/digest.py" "$base/xe/"
  if [[ -f "$save/digest.html" ]]; then install -m600 "$save/digest.html" "$base/xe/"; fi
  systemctl --user start observe-digest.service
}
trap restore ERR
systemctl --user stop observe-digest.service
sqlite3 -readonly "$base/digest-4990.db" ".backup '$save/digest.db'"
test "$(sqlite3 -readonly "$save/digest.db" 'pragma integrity_check')" = ok
echo "Verified source and digest backups $stamp"
install -m600 collectors/xe/digest.py collectors/xe/digest.html "$base/xe/"
systemctl --user start observe-digest.service
curl -fs --max-time 5 --retry 8 --retry-all-errors --retry-delay 1 -o /dev/null http://127.0.0.1:4982/health
trap - ERR
echo "Serving digest $tag on 127.0.0.1:4982"
