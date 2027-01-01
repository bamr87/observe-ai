#!/usr/bin/env bash
# Run on XE from a clean, tagged worktree after building the matching image.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
tag=$(git describe --tags --exact-match HEAD)
revision=$(git rev-parse HEAD)
image="localhost/observe-ai:$tag"
test -z "$(git status --porcelain)"
test "$(podman image inspect "$image" -f '{{index .Labels "org.opencontainers.image.revision"}}')" = "$revision"
base="$HOME/.local/share/agents-observe"
volume=observe-ai-review-data
v=$(podman volume inspect "$volume" -f '{{.Mountpoint}}')
db="$v/tenants/default/observe.db"
stamp=$(date +%Y%m%d-%H%M%S)
save="$base/rollback-$stamp"
old="observe-ai-review-before-$stamp"
units=(codex-observe observe-providers observe-grok-cloud observe-desktop-approval grok-bot-observe observe-digest)
new=(observe-xe-reporter observe-xe-sources)
mkdir -p "$save"
for service in "${units[@]}" "${new[@]}"; do
  unit="$HOME/.config/systemd/user/$service.service"
  if [[ -f "$unit" ]]; then cp "$unit" "$save/"; fi
done
if [[ -d "$base/xe" ]]; then cp -a "$base/xe" "$save/"; fi
test -r "$base/codex/.env"
systemctl --user stop "${units[@]}"
for service in "${new[@]}"; do
  if systemctl --user is-active --quiet "$service"; then systemctl --user stop "$service"; fi
done
trap 'echo "Deployment stopped. See the rollback instructions in collectors/xe/README.md." >&2' ERR
snapshot="$v/xe-before-$stamp.db"
podman unshare sqlite3 -readonly "$db" '.timeout 15000' ".backup '$snapshot'"
podman unshare chmod 600 "$snapshot"
test "$(podman unshare sqlite3 -readonly "$snapshot" 'pragma integrity_check')" = ok
echo "Verified xe-before-$stamp.db"
podman stop observe-ai-review
podman rename observe-ai-review "$old"
python3 -B collectors/xe/facts.py | podman run --rm -i --network none -v "$volume:/data" "$image" \
  node --import tsx --input-type=module -e "$(cat collectors/xe/repair.mjs)"
test "$(podman run --rm --network none -v "$volume:/data" "$image" node --input-type=module -e "import Database from 'better-sqlite3';console.log(new Database('/data/tenants/default/observe.db',{readonly:true}).pragma('integrity_check',{simple:true}))")" = ok
podman run -d --name observe-ai-review --network=pasta:--map-host-loopback,10.0.2.2 \
  -e OBSERVE_AI_PROMETHEUS_URL=http://10.0.2.2:9091 \
  -e OBSERVE_AI_ELASTICSEARCH_URL=http://10.0.2.2:9200 \
  -e OBSERVE_AI_PHOENIX_URL=http://10.0.2.2:6006 \
  -e OBSERVE_AI_TRANSCRIPT_STATS=0 -e OBSERVE_AI_SHUTDOWN_DELAY_MS=0 \
  -p 127.0.0.1:4990:4990 -v "$volume:/data" "$image"
curl -fs --max-time 5 --retry 10 --retry-all-errors --retry-delay 1 -o /dev/null http://127.0.0.1:4990/api/health
# Only the reporter reads this credential. Do not send it to stdout or argv.
if [[ ! -s "$base/xe-machine" ]]; then
  podman exec -i observe-ai-review node --import tsx --input-type=module <<'JS'
import {ControlDb} from './src/platform/control-db.ts'
import {writeFileSync} from 'node:fs'
const db=new ControlDb('/data/control.db')
const issued=db.createToken({tenantId:'default',role:'machine',name:'xe-report'})
writeFileSync('/data/xe-machine',issued.token,{mode:0o600,flag:'wx'})
JS
  podman unshare install -m600 "$v/xe-machine" "$base/xe-machine"
  podman unshare rm "$v/xe-machine"
fi
install -d -m700 "$base/xe"
install -m600 collectors/xe/*.py collectors/xe/*.mjs collectors/xe/*.html "$base/xe/"
chmod 700 "$base/xe/open-dashboard.py"
install -m600 collectors/xe/*.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now "${new[@]}"
systemctl --user start "${units[@]}"
echo "Serving $revision. Previous container $old"
