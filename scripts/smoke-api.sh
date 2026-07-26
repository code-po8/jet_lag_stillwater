#!/usr/bin/env bash
#
# Deploy smoke test for the `api` image (issue #47).
#
# Boots the production server container and hits the endpoint Railway uses as
# its healthcheck (`healthcheckPath = "/health"` in railway.api.toml). The unit
# and integration suites exercise the app via Fastify's inject/real sockets, but
# nothing verified that the built IMAGE starts: the runtime stage's file layout,
# the CMD, the shared-package resolution, and PORT binding are all invisible to
# them.
#
# Runs without a database on purpose. The server needs Postgres for room
# persistence, but /health must answer regardless — that is what makes it a
# usable liveness probe. If booting without a DB ever becomes fatal, Railway's
# healthcheck would fail on every cold start and this should catch it.
#
# Usage: scripts/smoke-api.sh [image-tag]
set -euo pipefail

IMAGE="${1:-jetlag-api-smoke}"
PORT=8098
CONTAINER="jetlag-api-smoke-$$"

pass=0
fail=0

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

check() {
  local label="$1" actual="$2" expected="$3"
  if [ "$actual" = "$expected" ]; then
    echo "  ok   $label"
    pass=$((pass + 1))
  else
    echo "  FAIL $label"
    echo "         expected: $expected"
    echo "         actual:   $actual"
    fail=$((fail + 1))
  fi
}

status_of() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$PORT$1"; }

echo "==> Building $IMAGE from server/Dockerfile"
docker build -f server/Dockerfile -t "$IMAGE" . >/dev/null

echo "==> Starting container"
docker run -d --name "$CONTAINER" -p "$PORT:3000" -e PORT=3000 "$IMAGE" >/dev/null

echo "==> Waiting for the server to bind"
ready=0
for _ in $(seq 1 45); do
  if ! docker ps -q --filter "name=$CONTAINER" | grep -q .; then
    echo "  FAIL container exited during startup"
    echo "  --- container logs ---"
    docker logs "$CONTAINER" 2>&1 | tail -30
    exit 1
  fi
  if [ "$(status_of /health)" != "000" ]; then
    ready=1
    break
  fi
  sleep 1
done

if [ "$ready" != "1" ]; then
  echo "  FAIL server never answered on port $PORT"
  echo "  --- container logs ---"
  docker logs "$CONTAINER" 2>&1 | tail -30
  exit 1
fi

echo "==> Smoke checks"

# The exact probe Railway uses; a non-200 here means every deploy is marked
# unhealthy and rolled back.
check "GET /health returns 200" "$(status_of /health)" "200"

# An unknown route must 404, not 500 — a 500 would mean the error handler
# itself is broken in the built image.
check "unknown route returns 404" "$(status_of /definitely-not-a-route)" "404"

echo
if [ "$fail" -gt 0 ]; then
  echo "SMOKE FAILED: $fail failed, $pass passed"
  echo "--- container logs ---"
  docker logs "$CONTAINER" 2>&1 | tail -30
  exit 1
fi
echo "SMOKE PASSED: $pass checks"
