#!/usr/bin/env bash
# CI check of deploy/nginx/shopapp.conf.example: runs the real template
# in an nginx container (self-signed cert) in front of the e2e PocketBase on
# 127.0.0.1:8090, then checks that the admin surface is blocked, that every
# collection of the app is on the API allow-list, and that the security
# headers are present. Needs Docker and sudo (for /etc/hosts).
set -euo pipefail

DOMAIN=einkauf.example.com
WORK=$(mktemp -d)
LE="$WORK/letsencrypt"
mkdir -p "$LE/live/$DOMAIN" "$WORK/conf.d"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$DOMAIN" \
  -keyout "$LE/live/$DOMAIN/privkey.pem" -out "$LE/live/$DOMAIN/fullchain.pem" 2>/dev/null
openssl dhparam -dsaparam -out "$LE/ssl-dhparams.pem" 2048 2>/dev/null
echo "ssl_protocols TLSv1.2 TLSv1.3;" > "$LE/options-ssl-nginx.conf"
# Listen on 127.0.0.1 only: some CI machines run a proxy of their own on
# 127.0.0.2:443, and nginx can't take 0.0.0.0:443 next to it.
sed 's/^\( *listen \)443 /\1127.0.0.1:443 /' deploy/nginx/shopapp.conf.example > "$WORK/conf.d/shopapp.conf"
grep -q '^ *listen 127\.0\.0\.1:443 ' "$WORK/conf.d/shopapp.conf" || { echo "FAIL no IPv4 listen line in the template"; exit 1; }

docker run -d --name nginx-test --network host \
  -v "$LE:/etc/letsencrypt:ro" -v "$WORK/conf.d:/etc/nginx/conf.d:ro" nginx:stable >/dev/null
grep -q "$DOMAIN" /etc/hosts || echo "127.0.0.1 $DOMAIN" | sudo tee -a /etc/hosts >/dev/null

URL="https://$DOMAIN"
up=
for _ in $(seq 1 20); do curl -ks -o /dev/null "$URL/api/health" && { up=1; break; }; sleep 0.5; done
if [ -z "$up" ]; then
  # Say why, instead of ending on the next curl's exit code.
  echo "FAIL nginx does not answer on $URL"
  docker ps -a --filter name=nginx-test
  docker logs nginx-test 2>&1 | tail -20
  sudo ss -ltnp '( sport = :443 )' || true
  exit 1
fi

fail=0
expect_status() { # path method expected
  local got
  got=$(curl -ks --path-as-is -o /dev/null -w '%{http_code}' -X "$2" "$URL$1")
  if [ "$got" = "$3" ]; then echo "ok   $2 $1 -> $got"; else echo "FAIL $2 $1 -> $got (want $3)"; fail=1; fi
}
expect_status /api/health GET 200
expect_status /login GET 200
# Single sign-on return address (a client-side route of the app).
expect_status /login/callback GET 200

# Admin surface: dashboard and every superuser / settings API.
expect_status /_ GET 404
expect_status /_/ GET 404
expect_status /api/collections/_superusers/auth-with-password POST 404
expect_status /api/collections/_superusers/records GET 404
# PocketBase also accepts the collection id and any letter case.
expect_status /api/collections/pbc_3142635823/auth-with-password POST 404
expect_status /api/collections/pbc_3142635823/records GET 404
expect_status /api/collections/_SUPERUSERS/auth-with-password POST 404
expect_status /api/collections/_Superusers/request-password-reset POST 404
# Path tricks must not turn an allowed prefix into the superuser collection.
expect_status /api/collections/users/../_superusers/auth-with-password POST 404
expect_status /api/collections/users/%2e%2e/_superusers/auth-with-password POST 404
expect_status /api/collections/users/..%2f_superusers/auth-with-password POST 404
expect_status /api/collections//_superusers/auth-with-password POST 404
expect_status /api/collections GET 404
expect_status /api/collections/users GET 404
expect_status /api/collections/import PUT 404
expect_status /api/settings GET 404
expect_status /api/backups GET 404
expect_status /api/logs GET 404
expect_status /api/crons GET 404
expect_status /api/batch POST 404
expect_status /api/ GET 404
expect_status /api/not-a-real-endpoint GET 404
# PocketBase's popup/realtime OAuth2 flow; the app uses the redirect flow, so it stays closed.
expect_status /api/oauth2-redirect GET 404
expect_status /api/oauth2-redirect POST 404

# Every collection the app uses must be on the template's allow-list: ask
# PocketBase (directly, as the e2e admin) for its collections and check that
# each one answers through nginx. A guest gets 200 with an empty list.
token=$(curl -fs -X POST http://127.0.0.1:8090/api/collections/_superusers/auth-with-password \
  -H 'content-type: application/json' \
  -d '{"identity":"admin@example.com","password":"admin-password-123"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')
collections=$(curl -fs "http://127.0.0.1:8090/api/collections?perPage=200&fields=name,system" -H "Authorization: $token" \
  | python3 -c 'import sys,json; print(" ".join(c["name"] for c in json.load(sys.stdin)["items"] if not c["system"]))')
[ -n "$collections" ] || { echo "FAIL no collections found"; fail=1; }
for c in $collections; do expect_status "/api/collections/$c/records" GET 200; done
# Login endpoints and file tokens (401 = reached PocketBase, which wants a login).
expect_status /api/collections/users/auth-methods GET 200
# Single sign-on code exchange: 403 = reached PocketBase, which has no provider in this test.
expect_status /api/collections/users/auth-with-oauth2 POST 403
expect_status /api/files/token POST 401
# 400 = reached PocketBase, which misses the fields; 401 = it wants a session.
expect_status /api/collections/users/auth-with-password POST 400
expect_status /api/collections/users/auth-refresh POST 401
# A single record passes too (404 comes from PocketBase, as JSON; nginx's own 404 is HTML).
if curl -ks "$URL/api/collections/users/records/doesnotexist000" | grep -q '"status":404'; then
  echo "ok   single record reaches PocketBase"
else
  echo "FAIL single record does not reach PocketBase"; fail=1
fi
# Everything else under a collection stays closed, whatever PocketBase would
# answer: blocked = nginx's own 404 page, not PocketBase's JSON.
expect_blocked() { # path method
  local body
  expect_status "$1" "$2" 404
  body=$(curl -ks --path-as-is -X "$2" "$URL$1")
  if ! grep -q '<center>nginx' <<<"$body"; then echo "FAIL $2 $1 reached PocketBase"; fail=1; fi
}
for p in request-otp auth-with-otp request-password-reset confirm-password-reset \
         request-verification confirm-verification request-email-change confirm-email-change \
         impersonate/doesnotexist000 not-a-real-endpoint auth-refresh/ auth-methods/x; do
  expect_blocked "/api/collections/users/$p" POST
done
expect_blocked /api/collections/users/truncate DELETE
expect_blocked /api/collections/stores/truncate DELETE
# Home AI: only this exact path, and only with the token (scripts/e2e-setup.sh).
expect_status /api/mcp POST 401
expect_status /api/mcp/ POST 404
expect_status /api/MCP POST 404
got=$(curl -ks -o /dev/null -w '%{http_code}' "$URL/api/mcp" -H 'content-type: application/json' \
  -H 'Authorization: Bearer mcp-test-mcp-test-mcp-test-mcp-test' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}')
if [ "$got" = 200 ]; then echo "ok   MCP with token"; else echo "FAIL MCP with token -> $got (want 200)"; fail=1; fi

headers=$(curl -ks -D - -o /dev/null "$URL/login" | tr -d '\r')
for h in "strict-transport-security: max-age=31536000" \
         "content-security-policy: frame-ancestors 'none'" \
         "x-frame-options: DENY" \
         "x-content-type-options: nosniff" \
         "referrer-policy: same-origin" \
         "permissions-policy: camera=(self)"; do
  if grep -qi "^$h" <<<"$headers"; then echo "ok   header $h"; else echo "FAIL header $h"; fail=1; fi
done

if [ "$fail" != 0 ]; then
  docker logs nginx-test 2>&1 | tail -20
  exit 1
fi
echo "nginx template OK"
