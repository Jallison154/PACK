#!/usr/bin/env bash
# Checks that a running Pack site serves the right pages and headers.
# Usage: scripts/check-web.sh http://192.168.10.76
set -euo pipefail

base="${1:?Usage: check-web.sh <url>}"
base="${base%/}"
failed=0

# check <path> <status> <text expected in the headers>...
check() {
  local path="$1" status="$2" headers text
  shift 2
  headers="$(curl -sS -m 15 -o /dev/null -D - "$base$path" | tr -d '\r')"
  for text in " $status" "$@"; do
    if ! grep -qiF -- "$text" <<<"$headers"; then
      echo "FAIL $path: expected \"$text\""
      failed=1
    fi
  done
}

security=("X-Frame-Options: DENY" "X-Content-Type-Options: nosniff" "Referrer-Policy:" "Permissions-Policy:")
script="$(curl -sS -m 15 "$base/" | grep -o '/assets/[^"]*\.js' | head -1)"
[[ -n "$script" ]] || { echo "FAIL /: no app script in the page"; exit 1; }

check / 200 "Content-Type: text/html" "Cache-Control: no-cache" "${security[@]}"
check /person/some-id 200 "Content-Type: text/html" "${security[@]}"
check "$script" 200 "javascript" "immutable" "${security[@]}"
check /sw.js 200 "javascript" "no-store" "${security[@]}"
check /manifest.webmanifest 200 "Content-Type: application/manifest+json" "${security[@]}"
check /favicon.png 200 "Content-Type: image/png"
check /missing.png 404 "${security[@]}"
check /assets/missing.js 404
check /.env 403

[[ "$failed" == 0 ]] && echo "All checks passed for $base"
exit "$failed"
