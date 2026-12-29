#!/usr/bin/env bash
# Smoke-tests a production image: non-root, hardened flags, encrypted settings,
# health check, content security policy. Used by CI and by the release workflow.
#   bash scripts/smoke-image.sh <image>
set -euo pipefail

image=${1:?usage: smoke-image.sh <image>}
name=shopapp-smoke

fail() {
  echo "::error::$1"
  docker logs "$name" 2>&1 | tail -30 | sed 's/^/::error::log: /' || true
  exit 1
}
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

key=$(openssl rand -hex 16)
docker run -d --name "$name" -p 127.0.0.1:8090:8090 \
  --security-opt no-new-privileges:true --cap-drop ALL \
  -e PB_ENCRYPTION_KEY="$key" "$image" || fail "docker run failed"
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:8090/api/health >/dev/null && break; sleep 1; done
curl -fs http://127.0.0.1:8090/api/health >/dev/null || fail "health check failed"
login=$(curl -fs http://127.0.0.1:8090/login) || fail "/login failed"
grep -qi 'content-security-policy' <<< "$login" || fail "no CSP meta tag in /login"
uid=$(docker exec "$name" id -u) || fail "docker exec failed"
[ "$uid" = "10001" ] || fail "container runs as uid $uid, expected 10001"
docker exec "$name" /pb/pocketbase superuser upsert ci@example.com ci-password-123456 \
  --dir /pb/pb_data --encryptionEnv=PB_ENCRYPTION_KEY \
  || fail "superuser upsert failed"
echo "image smoke test OK"
