#!/usr/bin/env bash
# Apply only on XE after the tagged deployment. Do not edit the fleet Quadlet.
set -euo pipefail
umask 077
dir=$HOME/.config/containers/systemd
overlay=$dir/ollama.container.d/90-observe-ai.conf
base=$HOME/.local/share/agents-observe/xe
ctl() { systemctl --user "$@"; }
probe() { curl -fsS --max-time 3 --retry 8 --retry-connrefused --retry-delay 1 -o /dev/null "http://127.0.0.1:$1/api/version"; }
restore() {
  ctl disable --now observe-xe-ollama.service || true
  rm -f "$overlay"
  ctl daemon-reload
  ctl restart ollama.service
  probe 11434
}

if [[ ${1:-} == --restore ]]; then
  test -e "$overlay"
  restore
  exit 0
fi
test -r "$dir/ollama.container"
grep -qx 'PublishPort=127.0.0.1:11434:11434' "$dir/ollama.container"
(cd "$base" && /usr/bin/python3 -B -c 'import ollama_relay; ollama_relay.app()')
probe 11434
if [[ -e "$overlay" ]]; then
  probe 11435
  ctl restart observe-xe-ollama.service
  probe 11434
  exit 0
fi
/usr/bin/python3 -c 'import socket; socket.socket().bind(("127.0.0.1",11435))'
mkdir -p "$(dirname "$overlay")"
trap 'echo "Rolling back the Ollama port change" >&2; restore' ERR
printf '%s\n' '[Container]' 'PublishPort=' 'PublishPort=127.0.0.1:11435:11434' >"$overlay"
ctl daemon-reload
unit=$(ctl show ollama.service -p FragmentPath --value)
grep -qF '127.0.0.1:11435:11434' "$unit"
if grep -qF '127.0.0.1:11434:11434' "$unit"; then false; fi
ctl restart ollama.service
probe 11435
ctl enable --now observe-xe-ollama.service
probe 11434
trap - ERR
