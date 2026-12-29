#!/usr/bin/env bash
set -euo pipefail
curl -fsS -o /dev/null -u "elastic:$ELASTIC_PASSWORD" -H 'kbn-xsrf: true' \
  -F file=@/stack/kibana/dashboards.ndjson \
  'http://kibana:5601/api/saved_objects/_import?overwrite=true'
echo "kibana: saved searches and dashboards are in place"
