#!/bin/bash
# The first thing that runs in the box, as root: starts Docker when the check needs it, runs the
# check as an ordinary user, and leaves only downloaded images and build layers behind.
set -uo pipefail
exec 2>&1

# `docker stop` reaches everything here at once. The trap keeps this script alive long enough for
# the Docker inside to close its store, so every step below has to look at `stopped` itself.
stopped=
trap 'stopped=1' TERM

mkdir -p /cache/{npm,pip,go-build,go-mod,buildx}
chown runner:runner /cache /cache/*
chown -R runner:runner /checks

# Containers, volumes, networks and images built here, but not the images that were pulled. Docker
# keeps its build cache under the limit too, but only a minute after a build, when the box may be gone.
# It runs before the check as well, because a run that was stopped may have left some of them.
scrub() {
  docker ps -aq | xargs -r docker rm -fv
  docker volume prune -af
  docker network prune -f
  docker image ls --digests --format '{{.Digest}} {{.ID}}' | awk '$1 == "<none>" { print $2 }' | sort -u | xargs -r docker rmi -f
  docker builder prune -af --reserved-space 2.5GB
}

if [ "${CHECKS_DOCKER:-}" = 1 ]; then
  # Two daemons on one store would break it, and a run in another terminal may be using it.
  exec 9> /var/lib/docker/.checks-lock
  if ! flock -n 9; then
    echo "waiting for another run that uses the same store"
    flock 9 || exit 1
  fi
  [ -z "$stopped" ] || exit 1
  mkdir -p /etc/docker
  cp /checks/daemon.json /etc/docker/daemon.json
  dind dockerd > /var/log/dockerd.log 2>&1 9>&- &
  dockerd=$!
  for _ in $(seq 60); do
    [ -z "$stopped" ] || break
    docker info > /dev/null 2>&1 && break
    sleep 1
  done
  if [ -z "$stopped" ] && ! docker info > /dev/null 2>&1; then
    tail -40 /var/log/dockerd.log
    echo "Docker didn't start in the box. If this happens again, empty the caches: npm run check:clean"
    exit 1
  fi
  [ -n "$stopped" ] || scrub > /dev/null 2>&1
fi

code=1
if [ -z "$stopped" ]; then
  runuser -u runner -- node /checks/run-job.mjs
  code=$?
fi

if [ -n "${dockerd:-}" ]; then
  [ -n "$stopped" ] || scrub > /dev/null 2>&1
  kill "$dockerd"
  # A stop that arrives now ends `wait` early, and Docker may not be done yet.
  while kill -0 "$dockerd" 2> /dev/null; do wait "$dockerd"; done
fi
exit "$code"
