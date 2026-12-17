#!/usr/bin/env bash
# Tests of wfcoc_carry_jev_config (cook2-lib.sh): the Jev config `make wfcoc-jev` wrote in the main checkout reaches the
# runner's control worktree, and never overwrites one that is already there. No Docker, no network.
#   bash scripts/wfcoc/jev-config-carry.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
eval "$(sed -n '/^wfcoc_carry_jev_config()/,/^}/p' "$HERE/../cook2-lib.sh")"
M="$T/main"; W="$T/wt"; mkdir -p "$M/.cook2/S22-01/jev" "$W/.cook2/S22-01"
echo '{"mode":"active"}' > "$M/.cook2/S22-01/jev/config.json"

wfcoc_carry_jev_config "$M" "$W" S22-01; rc=$?
check "copies the main checkout's config into the worktree" '[ "$rc" = 0 ] && grep -q active "$W/.cook2/S22-01/jev/config.json"'
echo '{"mode":"off"}' > "$M/.cook2/S22-01/jev/config.json"
wfcoc_carry_jev_config "$M" "$W" S22-01; rc=$?
check "never overwrites a config already in the worktree" '[ "$rc" = 1 ] && grep -q active "$W/.cook2/S22-01/jev/config.json"'
wfcoc_carry_jev_config "$M" "$W" S9-09; rc=$?
check "nothing to copy when the main checkout has no config for the target" '[ "$rc" = 1 ] && [ ! -e "$W/.cook2/S9-09/jev/config.json" ]'
wfcoc_carry_jev_config "$M" "$M" S22-01; rc=$?
check "same directory: no-op" '[ "$rc" = 1 ]'
check "runner calls it before the checkout default" 'awk "/wfcoc_carry_jev_config/{a=NR} /jev-default\/config.json/{if(!b)b=NR} END{exit !(a&&b&&a<b)}" "$HERE/../cook2-runner.sh"'
[ "$fails" = 0 ] && echo "all ok" || { echo "$fails failed"; exit 1; }
