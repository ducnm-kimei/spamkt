#!/usr/bin/env bash
# Tests of wfcoc_carry_jev_config (cook2-lib.sh): the Jev config `make wfcoc-jev` wrote in the main checkout reaches the
# runner's control worktree, and never overwrites one that is already there. No Docker, no network.
#   bash scripts/wfcoc/jev-config-carry.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
eval "$(sed -n '/^wfcoc_carry_jev_config()/,/^}/p' "$HERE/../cook2-lib.sh")"
eval "$(sed -n '/^wfcoc_inherit_parent_jev_config()/,/^}/p' "$HERE/../cook2-lib.sh")"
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

# Lane of a sprint configured with make wfcoc-jev inherits the active sprint config before its first session.
PM="$T/parent-main"; PW="$T/lane-wt"; mkdir -p "$PM/.cook2/S25/jev" "$PW/.cook2/S25-01"
echo '{"mode":"active","scopes":["model","code_model"]}' > "$PM/.cook2/S25/jev/config.json"
wfcoc_inherit_parent_jev_config "$PM" "$PW" S25-01 S25; rc=$?
check "lane inherits the active sprint config when it has none" '[ "$rc" = 0 ] && grep -q active "$PW/.cook2/S25-01/jev/config.json"'
echo '{"mode":"off","scopes":[]}' > "$PW/.cook2/S25-01/jev/config.json"
wfcoc_inherit_parent_jev_config "$PM" "$PW" S25-01 S25; rc=$?
check "lane config already present is never overwritten" '[ "$rc" = 1 ] && grep -q off "$PW/.cook2/S25-01/jev/config.json"'
wfcoc_inherit_parent_jev_config "$PM" "$T/no-parent-wt" S25-02 S26; rc=$?
check "no parent sprint config: nothing copied" '[ "$rc" = 1 ] && [ ! -e "$T/no-parent-wt/.cook2/S26/jev/config.json" ] && [ ! -e "$T/no-parent-wt/.cook2/S25-02/jev/config.json" ]'
wfcoc_inherit_parent_jev_config "$PM" "$PM" S25-01 S25; rc=$?
check "lane inherit same directory: no-op" '[ "$rc" = 1 ]'
wfcoc_inherit_parent_jev_config "$PM" "$T/bad-parent-wt" S25-03 '../escape'; rc=$?
check "invalid parent sprint is refused" '[ "$rc" = 1 ] && [ ! -e "$T/bad-parent-wt/.cook2/S25-03/jev/config.json" ]'
# parent config in the leader's control worktree is used when main has none
mkdir -p "$T/main2/.cook2" "$T/main2-cook2-s26/.cook2/S26/jev" "$T/lane2/.cook2/S26-01"
echo '{"mode":"active","scopes":["model","code_model"]}' > "$T/main2-cook2-s26/.cook2/S26/jev/config.json"
wfcoc_inherit_parent_jev_config "$T/main2" "$T/lane2" S26-01 S26; rc=$?
check "lane inherits the leader worktree config when main has none" '[ "$rc" = 0 ] && grep -q active "$T/lane2/.cook2/S26-01/jev/config.json"'
check "runner inherits parent config after own config and before checkout default" 'awk "/wfcoc_carry_jev_config/{a=NR} /wfcoc_inherit_parent_jev_config/{if(!b)b=NR} /jev-default\/config.json/{if(!c)c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}" "$HERE/../cook2-runner.sh"'
[ "$fails" = 0 ] && echo "all ok" || { echo "$fails failed"; exit 1; }
