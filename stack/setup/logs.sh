#!/usr/bin/env bash
# Accounts, retention policies and index templates for the log store.
set -euo pipefail
es() {
  curl -fsS -o /dev/null -u "elastic:$ELASTIC_PASSWORD" -H 'Content-Type: application/json' \
    -X "$1" "http://elasticsearch:9200/$2" "${@:3}"
}

es POST _security/user/kibana_system/_password -d "{\"password\":\"$KIBANA_PASSWORD\"}"
es PUT _security/role/observe_writer -d '{"cluster":["monitor"],
  "indices":[{"names":["logs-observe.*"],"privileges":["auto_configure","create_doc"]}]}'
es PUT _security/role/observe_reader -d '{"cluster":["monitor"],
  "indices":[{"names":["logs-observe.*"],"privileges":["read","view_index_metadata"]}]}'
es PUT _security/user/observe_writer -d "{\"password\":\"$LOGS_WRITER_PASSWORD\",\"roles\":[\"observe_writer\"]}"
es PUT _security/user/observe_reader -d "{\"password\":\"$LOGS_READER_PASSWORD\",\"roles\":[\"observe_reader\"]}"

for file in /stack/elasticsearch/ilm/*.json; do es PUT "_ilm/policy/$(basename "$file" .json)" -d "@$file"; done
for file in /stack/elasticsearch/templates/*.json; do es PUT "_index_template/$(basename "$file" .json)" -d "@$file"; done
echo "logs: accounts, retention and templates are in place"
