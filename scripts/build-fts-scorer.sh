#!/usr/bin/env bash
set -euo pipefail

TARGET=${1:?usage: build-fts-scorer.sh <target> <output-directory>}
OUT=${2:?usage: build-fts-scorer.sh <target> <output-directory>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

case $(uname -s)-$(uname -m) in
  Linux-x86_64) host=linux-x64 ;;
  Linux-aarch64) host=linux-arm64 ;;
  Darwin-x86_64) host=darwin-x64 ;;
  Darwin-arm64) host=darwin-arm64 ;;
  *) echo 'Unsupported FTS5 scorer build platform' >&2; exit 1 ;;
esac
if [[ "$TARGET" != "$host" ]]; then
  echo "FTS5 scorer needs a native $TARGET runner (got $host)" >&2
  exit 1
fi
case "$host" in
  linux-*) flags=(-shared -Wl,--no-undefined); extension=so ;;
  darwin-*) flags=(-dynamiclib -mmacosx-version-min=13.5); extension=dylib ;;
esac

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# Only the public extension API headers are needed; the runtime supplies SQLite.
ZIP=sqlite-amalgamation-3500400.zip
curl --retry 3 -fsSL "https://www.sqlite.org/2025/$ZIP" -o "$WORK/$ZIP"
printf '%s  %s\n' 1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032 "$WORK/$ZIP" \
  | shasum -a 256 -c -
unzip -jq "$WORK/$ZIP" '*/sqlite3.h' '*/sqlite3ext.h' -d "$WORK"
mkdir -p "$OUT"
"${CC:-cc}" -std=c99 -O2 -ffp-contract=off -fPIC -fvisibility=hidden -Wall -Wextra -Werror \
  -I "$WORK" "${flags[@]}" "$ROOT/src/db/fts-scorer.c" -lm \
  -o "$OUT/codegraph-fts-scorer.$extension"
