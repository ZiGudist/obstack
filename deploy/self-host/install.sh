#!/bin/sh
# Installs obstack on this machine with Docker, or upgrades the install that is
# already here. Safe to run again: it keeps .env, and so every secret and setting.
#
#   ./install.sh                     download the released images and start
#   ./install.sh --build             build the images from this checkout instead
#   ./install.sh --store postgres    keep telemetry in Postgres, without ClickHouse
#
# Without a checkout, `curl -fsSL URL/install.sh | sh` puts the two files it needs in
# ./obstack (or $OBSTACK_DIR). Options then go after `sh -s --`.
set -eu

# The release this script installs: the commit whose images are published, for amd64 and
# arm64. Empty means that no published image set has everything this script relies on.
RELEASE="be0fcbb0325db5bfa311ba7c2a3cfc948d301273"

FILES_URL="${OBSTACK_FILES_URL:-https://raw.githubusercontent.com/ZiGudist/obstack/master/deploy/self-host}"

say() { printf '%s\n' "$*"; }
die() { printf 'obstack: %s\n' "$*" >&2; exit 1; }

# 48 hex characters: no quoting or URL-encoding to get wrong in a DSN.
secret() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }

# get NAME: its value in .env.
get() { sed -n "s/^$1=//p" .env | tail -n 1; }

# put NAME VALUE: sets it in .env and leaves every other line alone.
put() {
  awk -v name="$1" -v value="$2" '
    index($0, name "=") == 1 { if (!done) print name "=" value; done = 1; next }
    { print }
    END { if (!done) print name "=" value }' .env > .env.new
  mv .env.new .env
}

# taken PORT: something on this machine answers there. localhost and not 127.0.0.1, because
# a browser tries both of its addresses. curl's 7 is a refused connection, 6 no such host
# and 3 no such port. Without curl nothing is found, and Docker has the last word.
taken() {
  code=0
  curl -s -o /dev/null -m 2 --noproxy '*' "http://localhost:$1/" 2>/dev/null </dev/null || code=$?
  case "$code" in 3|6|7|127) return 1 ;; esac
}

# Stops on a port that another program has. Before the download or the build, because
# Docker finds out only after it, and OrbStack not at all: obstack starts, and the other program answers.
check_ports() {
  busy="" ports="OBSTACK_WEB_PORT:web:3000 OBSTACK_OTLP_HTTP_PORT:ingest:4318 OBSTACK_OTLP_GRPC_PORT:ingest:4317"
  # What must not be suggested: 4318 is free when 4317 is taken, but obstack needs it.
  used=" "
  for entry in $ports; do
    port="$(get "${entry%%:*}")"
    used="$used${port:-${entry##*:}} "
  done
  for entry in $ports; do
    name="${entry%%:*}" inside="${entry##*:}" service="${entry#*:}"
    port="$(get "$name")"
    port="${port:-$inside}"
    # Ours already, when this is an upgrade.
    ours="$(docker compose port "${service%:*}" "$inside" </dev/null 2>/dev/null)" || ours=""
    if [ "${ours##*:}" = "$port" ] || ! taken "$port"; then continue; fi
    free=$((port + 1))
    while case "$used" in *" $free "*) true ;; *) taken "$free" ;; esac; do free=$((free + 1)); done
    used="$used$free "
    busy="$busy
  $name=$port is taken, $free is free"
  done
  [ -z "$busy" ] || die "another program uses a port that obstack needs. Change it in $(pwd)/.env and run this again:$busy"
}

# write_env STORE COMMENT PROFILES. COMMENT is "# " where gRPC is served, because an
# empty address is what tells the app that it is not.
write_env() {
  cat > .env.new <<ENV
# Written by install.sh. Keep this file: the passwords in it open the databases that
# are already in the Docker volumes. Apply an edit by running ./install.sh again.

# --- Settings

# Your own Anthropic key turns on Explain, incident analysis and the agent.
ANTHROPIC_API_KEY=
# Days of telemetry to keep, 1 to 90.
OBSTACK_RETENTION_DAYS=30
# Where the ports listen. 127.0.0.1 is this machine only, and right with a proxy on it.
OBSTACK_BIND=${OBSTACK_BIND:-127.0.0.1}
OBSTACK_WEB_PORT=${OBSTACK_WEB_PORT:-3000}
OBSTACK_OTLP_HTTP_PORT=${OBSTACK_OTLP_HTTP_PORT:-4318}
OBSTACK_OTLP_GRPC_PORT=${OBSTACK_OTLP_GRPC_PORT:-4317}
# The addresses other machines use, such as https://obstack.example.com. Empty is
# localhost and the ports above. Sign-in works only at the first one.
OBSTACK_URL=${OBSTACK_URL:-}
OBSTACK_OTLP_URL=${OBSTACK_OTLP_URL:-}
$2OBSTACK_OTLP_GRPC_URL=

# --- This install. Do not edit.

COMPOSE_PROJECT_NAME=$project
COMPOSE_PROFILES=$3
OBSTACK_TELEMETRY_STORE=$1
OBSTACK_VERSION=
OBSTACK_IMAGE_PLATFORM=
OBSTACK_POSTGRES_PASSWORD=$(secret)
OBSTACK_CLICKHOUSE_INGEST_PASSWORD=$(secret)
OBSTACK_CLICKHOUSE_WEB_PASSWORD=$(secret)
OBSTACK_BETTER_AUTH_SECRET=$(secret)
ENV
  mv .env.new .env
}

main() {
  store="" build=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --build) build=1 ;;
      --store) shift; store="${1:-}"
        case "$store" in clickhouse|postgres) ;; *) die "--store takes clickhouse or postgres" ;; esac ;;
      *) die "unknown option $1; the options are --build and --store clickhouse|postgres" ;;
    esac
    shift
  done

  command -v docker >/dev/null 2>&1 || die "Docker is not installed: https://docs.docker.com/get-docker/"
  arch="$(docker version --format '{{.Server.Arch}}' 2>/dev/null)" || die "Docker is not running, or this user may not use it"
  compose="$(docker compose version --short 2>/dev/null)" || die "Docker Compose is missing: https://docs.docker.com/compose/install/"
  case "${compose#v}" in
    [01].*|2.[0-9].*|2.1[0-9].*|2.2[0-3].*) die "Docker Compose $compose is too old, obstack needs 2.24 or newer: https://docs.docker.com/compose/install/" ;;
  esac

  # .env holds the secrets, so nobody else may read it.
  umask 077

  # In a checkout the files are beside this script. Piped into sh, $0 is the shell.
  case "$0" in
    *install.sh) cd "$(dirname "$0")" ;;
    *)
      mkdir -p "${OBSTACK_DIR:-obstack}" && cd "${OBSTACK_DIR:-obstack}"
      for file in docker-compose.yml install.sh; do
        curl -fsSL "$FILES_URL/$file" -o "$file.new" || die "could not download $FILES_URL/$file"
        mv "$file.new" "$file"
      done
      chmod +x install.sh ;;
  esac
  source=""
  if [ -f docker-compose.build.yml ] && [ -f ../../apps/web/Dockerfile ]; then source=1; fi

  if [ -f .env ]; then
    say "Using the settings and secrets in $(pwd)/.env"
    if [ -n "$store" ] && [ "$store" != "$(get OBSTACK_TELEMETRY_STORE)" ]; then
      die "this install keeps its telemetry in $(get OBSTACK_TELEMETRY_STORE), and nothing copies it to $store"
    fi
  else
    project="${COMPOSE_PROJECT_NAME:-obstack-self-host}"
    # New passwords would not open an old database: Postgres sets its own only once.
    if [ -n "$(docker volume ls -q --filter "name=^${project}_postgres-data$")" ]; then
      die "the data of an earlier install is still here, but its $(pwd)/.env is not. Put that file back, or delete the data with: docker compose -p $project down -v"
    fi
    if [ "$store" = postgres ]; then
      write_env postgres "" ""
    else
      write_env clickhouse "# " clickhouse
    fi
    say "Wrote new secrets to $(pwd)/.env"
  fi
  # .env is what counts from here on. An exported value would win over it now and be gone
  # after the next restart.
  unset ANTHROPIC_API_KEY OBSTACK_BIND OBSTACK_WEB_PORT OBSTACK_OTLP_HTTP_PORT OBSTACK_OTLP_GRPC_PORT OBSTACK_URL OBSTACK_OTLP_URL

  if [ -n "$(get COMPOSE_FILE)" ]; then build=1; fi
  version="${OBSTACK_VERSION:-${RELEASE:-$(get OBSTACK_VERSION)}}"
  if [ -z "$build" ] && [ -z "$version" ]; then
    [ -n "$source" ] || die "no released images yet. Clone the repository and run deploy/self-host/install.sh --build"
    say "No released images yet, so building from this checkout."
    build=1
  fi

  platform=""
  if [ -n "$build" ]; then
    [ -n "$source" ] || die "--build needs a checkout of the repository"
    put COMPOSE_FILE docker-compose.yml:docker-compose.build.yml
  else
    put OBSTACK_VERSION "$version"
    # RELEASE is there for both. Another version may be for amd64 alone, as the first ones
    # were. A Mac can run those anyway, more slowly; an ARM Linux machine usually cannot.
    case "$version/$arch" in
      "$RELEASE/amd64"|"$RELEASE/arm64") known=1 ;;
      *) known="" ;;
    esac
    if [ -z "$known" ] && [ "$arch" != amd64 ] && ! docker manifest inspect "ghcr.io/zigudist/obstack-ingest:sha-$version" 2>/dev/null | grep -q "\"$arch\""; then
      [ "$(uname -s)" = Darwin ] || die "found no images of $version for $arch, which this machine is. Clone the repository and run deploy/self-host/install.sh --build"
      say "Found no images of $version for $arch, so this Mac will emulate those for amd64. ./install.sh --build in a checkout makes native ones."
      platform=linux/amd64
    fi
  fi
  put OBSTACK_IMAGE_PLATFORM "$platform"
  check_ports

  # </dev/null, here and below: when this script is piped into sh, stdin is the script.
  if [ -n "$build" ]; then
    say "Building obstack. The first build takes several minutes."
    if ! docker compose build </dev/null; then
      # Measured: the web app's build is killed at 2 GB and passes at 2.6.
      memory="$(docker info --format '{{.MemTotal}}' 2>/dev/null)" || memory=""
      if [ "${memory:-3000000000}" -lt 3000000000 ]; then
        die "the build failed. Docker has $((memory / 1000000)) MB of memory and the build needs about 3000: give it more and run this again"
      fi
      die "the build failed, for the reason above. Run this again to try once more"
    fi
  else
    say "Getting the images of obstack $version, up to 550 MB the first time."
    # `missing`, so that an edit of .env can be applied without a connection.
    docker compose pull --policy missing </dev/null ||
      die "the download failed, for the reason above. Run this again to try once more"
  fi
  started=1
  docker compose up -d --wait --wait-timeout 600 --remove-orphans </dev/null || started=""

  # Checked even after a failed start, because ingest may be up and answering. Images
  # from before this installer existed leave the public key on.
  open="$(docker compose exec -T postgres psql -U obstack -d obstack -tAc \
    "SELECT count(*) FROM api_keys WHERE id = 'key_dev_local' AND revoked_at IS NULL" </dev/null 2>/dev/null)" || open=""
  if [ "$open" = 1 ]; then
    docker compose stop ingest web </dev/null
    die "release $version is too old for this installer: it leaves a public API key working. obstack is stopped"
  fi
  if [ -z "$started" ] || [ "$open" != 0 ]; then
    docker compose ps -a </dev/null || true
    say ""
    say "The last lines of ingest and web:"
    docker compose logs --tail 3 ingest web </dev/null || true
    say ""
    die "it did not start. If those lines name a setting, or a port is taken, change it in $(pwd)/.env and run this again. For everything: cd $(pwd) && docker compose logs"
  fi

  url="$(get OBSTACK_URL)"
  url="${url:-http://localhost:$(get OBSTACK_WEB_PORT)}"
  say ""
  say "obstack is running at $url"
  case "$(get OBSTACK_BIND)" in
    ""|127.0.0.1|localhost) ;;
    *) say "Its ports are open to other machines, without HTTPS. With a proxy on this machine, set OBSTACK_BIND=127.0.0.1 in .env and run this again." ;;
  esac
  say "New here? Create your account at $url/signup. Then open Quickstart: it gives you an API key and waits for your first trace."
  say "Everything about this install is in $(pwd)"
}

# Last, so a download that was cut short runs nothing.
main "$@"
