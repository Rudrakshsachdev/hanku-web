#!/usr/bin/env bash
#
# Probe the live site from outside. Read-only: no SSH, nothing changed.
#   make verify

set -uo pipefail
cd "$(dirname "$0")/.."

URL=$(python3 -c "import yaml;print(yaml.safe_load(open('config.yml'))['site']['url'])")
COURSES=$(python3 -c "
import yaml
for c in yaml.safe_load(open('config.yml'))['payments']['courses']: print(c['key'])")

fail=0
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=1; }

echo "→ $URL"
echo
echo "Pages"
for p in "" about-us/ corporate-ai-training/ enroll-now/ intro-to-ai/ \
         foundations-for-ai/ in-depth-ai/ agents-camp/ terms/ privacy/ \
         thank-you/ message-received/ no-seats-available/; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/$p")
    [ "$code" = 200 ] && ok "/$p" || bad "/$p -> $code"
done

echo
echo "Payment routing"
for c in $COURSES; do
    loc=$(curl -sI "$URL/pay/$c" | tr -d '\r' | awk '/^[Ll]ocation:/{print $2}')
    [ -n "$loc" ] && ok "/pay/$c -> $loc" || bad "/pay/$c has no redirect"
done

echo
echo "Headers and errors"
curl -sI "$URL/" | grep -qi 'x-content-type-options' \
    && ok "security headers present" || bad "security headers missing"
curl -s "$URL/does-not-exist" | grep -qi 'hanku' \
    && ok "custom 404" || bad "custom 404 not served"
curl -sI "http://${URL#https://}/" | grep -qi '^location: https' \
    && ok "http redirects to https" || bad "http does not redirect"

echo
[ $fail -eq 0 ] && echo "All checks passed." || echo "Some checks FAILED."
exit $fail
