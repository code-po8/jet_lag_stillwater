#!/usr/bin/env bash
#
# Deploy smoke test for the `web` image (issue #47).
#
# Builds and BOOTS the production container, then asserts it actually serves
# traffic. CI previously validated only the source: lint, type-check, 1694 unit
# tests, 82 offline E2E and 10 multiplayer E2E were all green on the commit that
# took production down, because a `serve.json` with comment keys is valid JSON
# but invalid against serve-handler's closed schema. `serve` refused to start,
# the container never bound a port, and every request 502'd.
#
# Playwright can't cover this: it runs against Vite's dev server, which never
# reads serve.json. Anything consumed only at container start — serve.json, the
# Dockerfile CMD, PORT binding, the runtime stage's file layout — is invisible
# until deploy without this.
#
# Usage: scripts/smoke-web.sh [image-tag]
set -euo pipefail

IMAGE="${1:-jetlag-web-smoke}"
PORT=8099
CONTAINER="jetlag-web-smoke-$$"
# Matches the Railway build arg; any value works for a smoke test, but it must
# be present or the bundle ships with an empty API base (see Dockerfile.web).
VITE_API_URL="${VITE_API_URL:-http://localhost:3000}"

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

check_contains() {
  local label="$1" haystack="$2" needle="$3"
  case "$haystack" in
    *"$needle"*)
      echo "  ok   $label"
      pass=$((pass + 1))
      ;;
    *)
      echo "  FAIL $label"
      echo "         expected to contain: $needle"
      echo "         actual:              $haystack"
      fail=$((fail + 1))
      ;;
  esac
}

status_of() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$PORT$1"; }
header_of() {
  curl -sI --max-time 10 "http://127.0.0.1:$PORT$1" \
    | tr -d '\r' | grep -i "^$2:" | cut -d' ' -f2- | tr -d '\n'
}

echo "==> Building $IMAGE from Dockerfile.web"
docker build -f Dockerfile.web --build-arg "VITE_API_URL=$VITE_API_URL" -t "$IMAGE" . >/dev/null

echo "==> Starting container"
docker run -d --name "$CONTAINER" -p "$PORT:3000" -e PORT=3000 "$IMAGE" >/dev/null

# Wait for the port to bind. A boot failure shows up as the container exiting or
# never listening — both must fail loudly here rather than hang until timeout.
echo "==> Waiting for the server to bind"
ready=0
for _ in $(seq 1 30); do
  if ! docker ps -q --filter "name=$CONTAINER" | grep -q .; then
    echo "  FAIL container exited during startup"
    echo "  --- container logs ---"
    docker logs "$CONTAINER" 2>&1 | tail -30
    exit 1
  fi
  if [ "$(status_of /)" != "000" ]; then
    ready=1
    break
  fi
  sleep 1
done

if [ "$ready" != "1" ]; then
  echo "  FAIL server never bound port $PORT"
  echo "  --- container logs ---"
  docker logs "$CONTAINER" 2>&1 | tail -30
  exit 1
fi

# `serve` logs config rejection and exits; if it ever degrades instead of
# exiting, an ERROR line still means the config was not applied.
if docker logs "$CONTAINER" 2>&1 | grep -q 'ERROR'; then
  echo "  FAIL server logged an ERROR during startup"
  docker logs "$CONTAINER" 2>&1 | tail -30
  exit 1
fi

echo "==> Smoke checks"

check "GET / returns 200" "$(status_of /)" "200"

body_len=$(curl -s --max-time 10 "http://127.0.0.1:$PORT/" | wc -c)
if [ "$body_len" -gt 100 ]; then
  echo "  ok   GET / returns a non-empty body ($body_len bytes)"
  pass=$((pass + 1))
else
  echo "  FAIL GET / body too small ($body_len bytes)"
  fail=$((fail + 1))
fi

# Proves the runtime stage actually contains dist/assets, not just index.html.
ASSET=$(curl -s --max-time 10 "http://127.0.0.1:$PORT/" \
  | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | head -1)
if [ -n "$ASSET" ]; then
  echo "  ok   index.html references a hashed bundle ($ASSET)"
  pass=$((pass + 1))
  check "hashed asset returns 200" "$(status_of "/$ASSET")" "200"
  check_contains "hashed asset is immutable" "$(header_of "/$ASSET" cache-control)" "immutable"
else
  echo "  FAIL index.html references no hashed bundle"
  fail=$((fail + 1))
fi

# The `-s` SPA fallback flag: a deep route must return the app shell, not 404.
check "SPA fallback serves a deep route" "$(status_of /game)" "200"

# The cache-busting policy from #43 — the whole point of serve.json. Asserted
# end-to-end here because a statically-valid config can still fail to apply.
check "index.html is revalidated" "$(header_of / cache-control)" "no-cache"
check "sw.js is revalidated" "$(header_of /sw.js cache-control)" "no-cache"
check "registerSW.js is revalidated" "$(header_of /registerSW.js cache-control)" "no-cache"

echo
if [ "$fail" -gt 0 ]; then
  echo "SMOKE FAILED: $fail failed, $pass passed"
  echo "--- container logs ---"
  docker logs "$CONTAINER" 2>&1 | tail -30
  exit 1
fi
echo "SMOKE PASSED: $pass checks"
