#!/usr/bin/env bash
#
# Probe the live site from outside. Read-only: no SSH, nothing changed.
#   make verify
#
# The page list is derived from src/pages/**/*.html front matter — the same
# source build.py uses — so adding or renaming a page updates this automatically.
# The previous hardcoded list had drifted: it still probed /in-depth-ai/ after
# that page became /applied-machine-learning/, and knew nothing about v2.

set -uo pipefail
cd "$(dirname "$0")/.."

read -r URL DOMAIN <<<"$(python3 -c "
import yaml
s = yaml.safe_load(open('config.yml'))['site']
print(s['url'], s['domain'])")"

ALIASES=$(python3 -c "
import yaml
for a in yaml.safe_load(open('config.yml'))['site'].get('aliases') or []: print(a)")

COURSES=$(python3 -c "
import yaml
for c in yaml.safe_load(open('config.yml'))['payments']['courses']: print(c['key'])")

# from<space>to for every retired URL. Same source the vhost renders from, so
# adding a redirect updates this automatically.
REDIRECTS=$(python3 -c "
import yaml
for r in yaml.safe_load(open('config.yml'))['site'].get('redirects') or []:
    print(r['from'], r['to'])")

# code<space>to for every QR / short link. Same source the vhost renders from,
# so adding a go_links entry updates this automatically.
GO_LINKS=$(python3 -c "
import yaml
for g in yaml.safe_load(open('config.yml'))['site'].get('go_links') or []:
    print(g['code'], g['to'])")

# path: lines from every page's front matter, v1 and v2 kept apart.
PATHS=$(python3 -c "
import pathlib, re
for f in sorted(pathlib.Path('src/pages').rglob('*.html')):
    m = re.search(r'^path:\s*(\S+)', f.read_text(), re.M)
    if m: print(m.group(1))")
# /404.html is declared `internal` in the vhost: it is reachable only through
# nginx's own error redirect, so a direct request correctly returns 404. It is
# checked further down by the custom-404 body test instead.
V1=$(echo "$PATHS" | grep -v '^/v2/' | grep -v '^/404\.html$' | sort)
V2=$(echo "$PATHS" | grep    '^/v2/' | sort)

fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=1; }
head() { printf '\n\033[1m%s\033[0m\n' "$1"; }

code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$1"; }

echo "→ $URL"

head "Pages — v1 ($(echo "$V1" | wc -w | tr -d ' '))"
for p in $V1; do
    c=$(code "$URL$p"); [ "$c" = 200 ] && ok "$p" || bad "$p -> $c"
done

head "Pages — v2 ($(echo "$V2" | wc -w | tr -d ' '))"
for p in $V2; do
    c=$(code "$URL$p"); [ "$c" = 200 ] && ok "$p" || bad "$p -> $c"
done

head "Assets"
for a in /assets/css/main.css /assets/css/v2.css /assets/js/main.js /assets/js/v2-nav.js \
         /assets/fonts/IBMPlexMono-Regular.woff2 /assets/fonts/Garet-Book.woff2 \
         /assets/img/hanku_with_name_vertical.png; do
    c=$(code "$URL$a"); [ "$c" = 200 ] && ok "$a" || bad "$a -> $c"
done

head "v2 isolation"
# Fetch each page once, then test the body via herestrings. A herestring is a
# file, not a pipe, so an early `grep -q` exit cannot SIGPIPE the producer the
# way `curl | grep -q` does under `pipefail` — that race turned a found tag into
# a spurious "missing" on machines whose pipe buffer is smaller than the page.
v2_body=$(curl -s --max-time 20 "$URL/v2/") || bad "could not fetch /v2/"
home_body=$(curl -s --max-time 20 "$URL/")  || bad "could not fetch /"

# v2 must not pull in v1's stylesheet: main.css is unscoped and overrides the
# design wherever v2.css does not restate a property.
grep -oE '<link[^>]*rel="stylesheet"[^>]*>' <<<"$v2_body" | grep -q 'main\.css' \
    && bad "/v2/ loads main.css (v1 styles will bleed in)" \
    || ok "/v2/ loads only v2.css"
grep -qi 'name="robots" content="noindex' <<<"$v2_body" \
    && ok "/v2/ is noindex" || bad "/v2/ is missing its noindex tag"
grep -qi 'name="robots" content="noindex' <<<"$home_body" \
    && bad "/ is noindex — the live site would drop out of search" || ok "/ is indexable"

head "No v2 page links back to v1"
for p in $V2; do
    leak=$(curl -s --max-time 20 "$URL$p" \
        | grep -oE 'href="/[^"]*"' | sed 's/href="//;s/"//' \
        | grep -v '^/v2/\|^/assets/\|^/pay/' | sort -u | tr '\n' ' ')
    [ -z "$leak" ] && ok "$p" || bad "$p leaks to v1: $leak"
done

head "Payment routing"
for c in $COURSES; do
    loc=$(curl -sI --max-time 20 "$URL/pay/$c" | tr -d '\r' | awk '/^[Ll]ocation:/{print $2}')
    case "$loc" in
        "") bad "/pay/$c has no redirect" ;;
        *razorpay*) bad "/pay/$c -> $loc (India link served to a default visitor)" ;;
        *) ok "/pay/$c -> $loc" ;;
    esac
done

head "Visitor country"
# Two letters from outside, or empty when the GeoIP database can't place us.
geo=$(curl -s --max-time 20 "$URL/geo/country")
geo_code=$(code "$URL/geo/country")
if [ "$geo_code" != 200 ]; then
    bad "/geo/country -> $geo_code"
elif grep -qE '^([A-Z]{2})?$' <<< "$geo"; then
    ok "/geo/country -> ${geo:-(empty)}"
else
    bad "/geo/country -> unexpected body: $geo"
fi

head "Redirects"
# Each retired URL must 301 to its new home. nginx's default absolute_redirect
# rewrites a relative target into a full URL, so accept both forms. The page the
# redirect lands on is already checked 200 in the Pages section above.
while read -r from to; do
    [ -z "$from" ] && continue
    hdr=$(curl -sI --max-time 20 "$URL$from" | tr -d '\r')
    st=$(printf '%s\n' "$hdr" | awk 'NR==1{print $2}')
    loc=$(printf '%s\n' "$hdr" | awk '/^[Ll]ocation:/{print $2}')
    if [ "$st" != 301 ]; then
        bad "$from -> $st (expected 301 to $to)"
    else
        case "$loc" in
            "$to"|"$URL$to") ok "$from -> $loc" ;;
            *) bad "$from -> $loc (expected $to)" ;;
        esac
    fi
done <<<"$REDIRECTS"

head "QR / short links"
# Each printed /go/<code> must 302 to its destination. 302 not 301 (so a
# repointed code is never cached), and accept relative or absolute Location
# like the redirects above. An empty go_links list skips straight past this.
while read -r code to; do
    [ -z "$code" ] && continue
    hdr=$(curl -sI --max-time 20 "$URL/go/$code" | tr -d '\r')
    st=$(printf '%s\n' "$hdr" | awk 'NR==1{print $2}')
    loc=$(printf '%s\n' "$hdr" | awk '/^[Ll]ocation:/{print $2}')
    if [ "$st" != 302 ]; then
        bad "/go/$code -> $st (expected 302 to $to)"
    else
        case "$loc" in
            "$to"|"$URL$to") ok "/go/$code -> $loc" ;;
            *) bad "/go/$code -> $loc (expected $to)" ;;
        esac
    fi
done <<<"$GO_LINKS"

head "Hostnames"
for a in $ALIASES; do
    loc=$(curl -sI --max-time 20 "https://$a/" | tr -d '\r' | awk '/^[Ll]ocation:/{print $2}')
    case "$loc" in
        "$URL"/*|"$URL") ok "https://$a/ -> $loc" ;;
        "") bad "https://$a/ does not redirect to $URL" ;;
        *) bad "https://$a/ -> $loc (expected $URL)" ;;
    esac
done
curl -sI --max-time 20 "http://$DOMAIN/" | grep -qi '^location: https' \
    && ok "http://$DOMAIN/ redirects to https" || bad "http://$DOMAIN/ does not redirect"

head "Headers and errors"
curl -sI --max-time 20 "$URL/" | grep -qi 'x-content-type-options' \
    && ok "security headers present" || bad "security headers missing"
[ "$(code "$URL/does-not-exist")" = 404 ] && ok "unknown path returns 404" || bad "unknown path does not 404"
curl -s --max-time 20 "$URL/does-not-exist" | grep -qi 'hanku' \
    && ok "custom 404 body" || bad "custom 404 not served"

echo
[ $fail -eq 0 ] && echo "All checks passed." || echo "Some checks FAILED."
exit $fail
