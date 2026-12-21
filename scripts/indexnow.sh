#!/usr/bin/env bash
# Submit SEOGlint URLs to IndexNow (Bing, Yandex, Naver, Seznam and other participants).
# Google does not use IndexNow.
#
# Usage:
#   ./scripts/indexnow.sh                       submit every URL in sitemap.xml
#   ./scripts/indexnow.sh https://www.seoglint.com/page.html [more URLs...]
#
# The key file must be live at https://www.seoglint.com/$KEY.txt before this works.

set -euo pipefail

KEY="27wkh46u8x2sy4gj1lipfuyre0seji2w"
HOST="www.seoglint.com"
KEY_LOCATION="https://$HOST/$KEY.txt"
ENDPOINT="https://api.indexnow.org/IndexNow"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ "$#" -gt 0 ]; then
  URLS=("$@")
else
  mapfile -t URLS < <(grep -o '<loc>[^<]*</loc>' "$ROOT/sitemap.xml" | sed 's|<loc>||;s|</loc>||')
fi

COUNT="${#URLS[@]}"
if [ "$COUNT" -eq 0 ]; then
  echo "No URLs to submit." >&2
  exit 1
fi
if [ "$COUNT" -gt 10000 ]; then
  echo "IndexNow accepts at most 10000 URLs per request (got $COUNT)." >&2
  exit 1
fi

for u in "${URLS[@]}"; do
  case "$u" in
    "https://$HOST/"*) ;;
    *) echo "Refusing to submit a URL outside https://$HOST/ : $u" >&2; exit 1 ;;
  esac
done

# Confirm the key file is reachable; IndexNow returns 403 without it.
STATUS="$(curl -fsS -o /dev/null -w '%{http_code}' "$KEY_LOCATION" || true)"
if [ "$STATUS" != "200" ]; then
  echo "Key file is not reachable at $KEY_LOCATION (HTTP ${STATUS:-no response})." >&2
  echo "Push $KEY.txt to the site root first, then run this again." >&2
  exit 1
fi

BODY="$(python3 - "$HOST" "$KEY" "$KEY_LOCATION" "${URLS[@]}" <<'PY'
import json, sys
host, key, loc, *urls = sys.argv[1:]
print(json.dumps({"host": host, "key": key, "keyLocation": loc, "urlList": urls}))
PY
)"

echo "Submitting $COUNT URL(s) to IndexNow..."
HTTP="$(curl -sS -o /tmp/indexnow-response.txt -w '%{http_code}' \
  -X POST "$ENDPOINT" \
  -H 'Content-Type: application/json; charset=utf-8' \
  --data-binary "$BODY")"

case "$HTTP" in
  200|202) echo "OK ($HTTP). Check Bing Webmaster Tools → IndexNow in a few minutes." ;;
  400) echo "400 Bad request: the JSON body was rejected." >&2 ;;
  403) echo "403 Forbidden: the key file does not match the key." >&2 ;;
  422) echo "422 Unprocessable: a URL does not belong to $HOST, or the key does not match." >&2 ;;
  429) echo "429 Too many requests: wait and try again later." >&2 ;;
  *)   echo "Unexpected response: $HTTP" >&2 ;;
esac
[ -s /tmp/indexnow-response.txt ] && cat /tmp/indexnow-response.txt
exit 0
