#!/usr/bin/env bash
# Proves this bundle on one machine: the real compose file, Caddyfile and
# ClickHouse config, with a local Postgres for Neon and Caddy's own CA for
# Let's Encrypt. Takes about a minute once the images are present.
#
#   ./test.sh
#
# Needs docker, curl and openssl. Uses its own project name, ports, subnets and
# throwaway passwords, and removes only what it created.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# An exported OBSTACK_POSTGRES_DSN would beat the test's env file and send the
# migrations to a real database.
for v in $(compgen -e | grep -E '^(OBSTACK_|COMPOSE_|CADDY_|TEST_)' || true); do unset "$v"; done

project="obstack-server-test-$$"
http=$((20000 + $$ % 10000)) https=$((30000 + $$ % 10000))
ingest_host=ingest.obstack.dev ch_host=clickhouse.obstack.dev
tmp="$(mktemp -d)"
ingest_pw="$(openssl rand -hex 32)" web_pw="$(openssl rand -hex 32)" pg_pw="$(openssl rand -hex 16)"
key="ok_test_$(openssl rand -hex 24)"
mkdir "$tmp/backups"
cat > "$tmp/env" <<ENV
OBSTACK_CLICKHOUSE_INGEST_PASSWORD=$ingest_pw
OBSTACK_CLICKHOUSE_WEB_PASSWORD=$web_pw
OBSTACK_POSTGRES_DSN='postgres://obstack:$pg_pw@postgres:5432/obstack?sslmode=disable'
OBSTACK_READ_SUBNET=10.213.72.0/28
OBSTACK_WRITE_SUBNET=10.213.72.16/28
OBSTACK_BACKUP_DIR=$tmp/backups
TEST_POSTGRES_PASSWORD=$pg_pw
TEST_HTTP_PORT=$http
TEST_HTTPS_PORT=$https
ENV

dc() { docker compose --progress quiet -p "$project" --env-file "$tmp/env" -f docker-compose.yml -f test/docker-compose.test.yml "$@"; }
finish() {
  code=$?
  [ "$code" = 0 ] || { echo "--- last logs"; dc logs --tail 40 2>&1 | grep -vE '\| +[0-9]+\. ' | cut -c1-300; }
  dc down -v --timeout 5 >/dev/null 2>&1 || true
  rm -rf "$tmp" 2>/dev/null || true
  exit "$code"
}
trap finish EXIT

step() { printf '\n== %s\n' "$1"; }
ok() { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; exit 1; }
# want LABEL PATTERN TEXT: TEXT must match the extended regex PATTERN.
want() { if grep -qE -- "$2" <<<"$3"; then ok "$1"; else fail "$1: wanted /$2/, got: $(printf '%s' "$3" | head -c 400)"; fi; }

# web HOST PATH [curl args]: body, then the status code on the last line.
web() {
  local host=$1 path=$2; shift 2
  curl -sS --path-as-is --max-time 20 --cacert "$tmp/ca.crt" --resolve "$host:$https:127.0.0.1" -w '\n%{http_code}' "$@" "https://$host:$https$path"
}
# As the web app does it: POST /, credentials in Basic auth.
as() { web "$ch_host" "/?database=obstack" -u "$1:$2" --data-binary "$3"; }
otlp() {
  local now; now="$(date +%s)"
  web "$ingest_host" /v1/traces -H "Authorization: Bearer $1" -H 'content-type: application/json' --data-binary "{\"resourceSpans\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"bundle-test\"}}]},\"scopeSpans\":[{\"spans\":[{\"traceId\":\"$2\",\"spanId\":\"$(openssl rand -hex 8)\",\"name\":\"hello\",\"kind\":2,\"startTimeUnixNano\":\"${now}000000000\",\"endTimeUnixNano\":\"${now}500000000\"}]}]}]}"
}
arrives() { # the span is readable through the public name within 15 s
  for _ in $(seq 30); do
    out="$(as obstack_web "$web_pw" "SELECT name, workspace_id FROM obstack.spans WHERE trace_id = '$1' FORMAT TSV")"
    if grep -q '^hello' <<<"$out"; then return 0; fi
    sleep 0.5
  done
  return 1
}
admin() { dc exec -T clickhouse clickhouse-client --query "$1"; } # `default`, over loopback
psql() { dc exec -T postgres psql -v ON_ERROR_STOP=1 -U obstack -d obstack -tAc "$1"; }
SECONDS=0

step "refuses to start with an empty secret"
for name in OBSTACK_CLICKHOUSE_INGEST_PASSWORD OBSTACK_CLICKHOUSE_WEB_PASSWORD OBSTACK_POSTGRES_DSN; do
  sed "s/^$name=.*/$name=/" "$tmp/env" > "$tmp/env.blank"
  if out="$(docker compose --env-file "$tmp/env.blank" -f docker-compose.yml config 2>&1)"; then fail "accepted an empty $name"; fi
  want "empty $name" "$name.*set it in .env" "$out"
done

step "first start, in the README's order: ingest, revoke the seeded key, then Caddy"
dc up -d --wait --quiet-pull ingest
logs="$(dc logs --no-log-prefix ingest)"
want "ClickHouse migrations applied" '"schema migrations applied","store":"clickhouse"' "$logs"
want "Postgres migrations applied" '"schema migrations applied","store":"postgres"' "$logs"
echo "        clickhouse: $(admin 'SELECT count() FROM obstack.schema_migrations') files, postgres: $(psql 'SELECT count(*) FROM schema_migrations') files"
want "seeded key revoked" '^key_dev_local.20' "$(psql "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = 'key_dev_local' RETURNING id, revoked_at")"
psql "INSERT INTO workspaces (id, org_id) VALUES ('ws_bundle', 'org_bundle');
      INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash)
      VALUES ('key_bundle', 'ws_bundle', 'bundle', 'ok_test', '$(printf '%s' "$key" | openssl dgst -sha256 | sed 's/.*= *//')')" >/dev/null
dc up -d --wait
dc cp caddy:/data/caddy/pki/authorities/local/root.crt "$tmp/ca.crt" >/dev/null 2>&1

step "a trace goes in through $ingest_host and comes out through $ch_host"
trace="$(openssl rand -hex 16)"
want "valid key: 200" '^200$' "$(otlp "$key" "$trace" | tail -1)"
arrives "$trace" || fail "the span never became readable: $out"
want "obstack_web reads it back, in the key's workspace" 'hello.ws_bundle' "$out"
want "unknown key: 401" '^401$' "$(otlp "ok_test_wrong" "$trace" | tail -1)"
want "seeded ok_dev_local: 401" '^401$' "$(otlp ok_dev_local "$trace" | tail -1)"

step "only obstack_web gets in through $ch_host"
image="$(dc config --images | grep obstack-clickhouse)"
direct() { # NETWORK USER PASSWORD: a client on one of the internal networks
  docker run --rm --platform linux/amd64 --network "${project}_$1" --entrypoint clickhouse-client "$image" \
    --host clickhouse --user "$2" --password "$3" --query 'SELECT currentUser()' 2>&1 || true
}
refused='Authentication failed'
want "control: obstack_ingest's password works on the write network" '^obstack_ingest' "$(direct write obstack_ingest "$ingest_pw")"
want "control: default works on loopback" '^default' "$(admin 'SELECT currentUser()')"
want "obstack_ingest, same password, on the read network: refused" "$refused" "$(direct read obstack_ingest "$ingest_pw")"
want "obstack_web on the write network: refused" "$refused" "$(direct write obstack_web "$web_pw")"
for who in "obstack_ingest:$ingest_pw" "default:"; do
  user=${who%%:*} pw=${who#*:}
  want "$user, Basic auth: refused" "$refused" "$(as "$user" "$pw" 'SELECT 1')"
  want "$user, X-ClickHouse-User headers: refused" "$refused" "$(web "$ch_host" / -H "X-ClickHouse-User: $user" -H "X-ClickHouse-Key: $pw" --data-binary 'SELECT 1')"
  want "$user, URL parameters: refused" "$refused" "$(web "$ch_host" "/?user=$user&password=$pw" --data-binary 'SELECT 1')"
  want "$user, forged X-Forwarded-For: refused" "$refused" "$(web "$ch_host" / -u "$user:$pw" -H 'X-Forwarded-For: 127.0.0.1, 10.213.72.18' --data-binary 'SELECT 1')"
done
want "no credentials: refused" "$refused" "$(web "$ch_host" / --data-binary 'SELECT 1')"
want "obstack_web, wrong password: refused" "$refused" "$(as obstack_web wrong 'SELECT 1')"
# The client is only told "authentication failed"; the server's log says why.
log="$(dc logs --no-log-prefix clickhouse)"
caddy_ip="$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_read\").IPAddress}}" "$(dc ps -q caddy)")"
for user in obstack_ingest default; do
  want "server's reason for $user: the address, not the password" "from: ${caddy_ip//./\\.}, user: $user: Authentication failed: .*IP_ADDRESS_NOT_ALLOWED" "$log"
done
admin 'SYSTEM FLUSH LOGS'
seen="$(admin "SELECT DISTINCT user, multiIf(isIPAddressInRange(IPv6NumToString(address), '::ffff:10.213.72.0/124'), 'read', isIPAddressInRange(IPv6NumToString(address), '::ffff:10.213.72.16/124'), 'write', 'loopback') AS net FROM system.query_log WHERE type = 'QueryFinish' AND user != '' ORDER BY ALL FORMAT CSV" | tr -d '"' | paste -sd' ' -)"
want "ClickHouse's own log agrees ($seen)" '^default,loopback obstack_ingest,write obstack_web,read$' "$seen"

step "obstack_web cannot write"
for sql in "INSERT INTO obstack.spans (trace_id) VALUES ('x')" "CREATE TABLE obstack.x (a UInt8) ENGINE = Memory" \
  "ALTER TABLE obstack.spans DELETE WHERE 1" "DROP TABLE obstack.spans" "SELECT * FROM url('http://caddy/', 'LineAsString')"; do
  want "$sql" 'ACCESS_DENIED|READONLY' "$(as obstack_web "$web_pw" "$sql")"
done

step "nothing else is reachable"
for path in /play /dashboard /binary /merges /jemalloc /js/uplot.js /replicas_status /metrics '/?query=SELECT%201'; do
  want "GET $ch_host$path: 404" '^404$' "$(web "$ch_host" "$path" | tail -1)"
done
want "POST $ch_host/play: 404" '^404$' "$(web "$ch_host" /play --data-binary 'SELECT 1' | tail -1)"
want "POST $ch_host/play/..: only ever a plain query" '^1$' "$(web "$ch_host" /play/.. -u "obstack_web:$web_pw" --data-binary 'SELECT 1' | head -1)"
want "GET $ch_host/ping: Ok" '^Ok' "$(web "$ch_host" /ping)"
for path in /healthz /metrics; do want "GET $ingest_host$path: 404" '^404$' "$(web "$ingest_host" "$path" | tail -1)"; done
# shellcheck disable=SC2046 # one argument per container
ports="$(docker inspect --format '{{range $c, $b := .HostConfig.PortBindings}}{{range $b}}{{$c}}->{{.HostPort}}{{"\n"}}{{end}}{{end}}' $(dc ps -q) | grep . | sort | paste -sd' ' -)"
want "the project's only published ports are Caddy's two: $ports" "^443/tcp->$https 80/tcp->$http\$" "$ports"

step "data survives docker compose down and up"
dc down
dc up -d --wait
arrives "$trace" || fail "the span is gone"
ok "the span is still there"
want "ok_dev_local is still revoked" '^401$' "$(otlp ok_dev_local "$trace" | tail -1)"

step "backup and restore"
count="SELECT (SELECT count() FROM obstack.spans), (SELECT count() FROM obstack.trace_summaries), (SELECT count() FROM obstack.schema_migrations)"
before="$(admin "$count")"
want "BACKUP" BACKUP_CREATED "$(admin "BACKUP DATABASE obstack TO Disk('backups', 'test.zip')")"
[ -s "$tmp/backups/test.zip" ] || fail "no backup file on the host"
ok "the file is on the host: $(wc -c < "$tmp/backups/test.zip" | tr -d ' ') bytes"
dc stop ingest
admin "DROP DATABASE obstack SYNC"
want "RESTORE" RESTORED "$(admin "RESTORE DATABASE obstack FROM Disk('backups', 'test.zip')")"
dc up -d --wait
want "row counts match ($before)" "^$before\$" "$(admin "$count")"
trace="$(openssl rand -hex 16)"
want "ingest accepts traces again" '^200$' "$(otlp "$key" "$trace" | tail -1)"
arrives "$trace" || fail "a new span never arrived after the restore"
ok "a new trace arrives in the restored tables"

printf '\nAll checks passed in %ss.\n' "$SECONDS"
