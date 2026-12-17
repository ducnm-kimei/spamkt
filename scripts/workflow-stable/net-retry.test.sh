#!/usr/bin/env bash
# Tests of cook2_net_flake / cook2_net_retry (common.sh): a check that failed only because the network flaked is retried
# and, if it stays red, is reported as a network problem (verify.sh exit 2), never as code for a paid fix round.
# No Docker, no network.
#   bash scripts/workflow-stable/net-retry.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
# common.sh refuses to load in the owner's main stack, so take just the two functions out of it
eval "$(sed -n '/^cook2_net_flake()/,/^}/p;/^cook2_net_retry()/,/^}/p' "$HERE/common.sh")"
export COOK2_NET_RETRY_SLEEP=0

flake() { printf '%s\n' "$1" > "$T/l"; cook2_net_flake "$T/l"; }
check "Docker Hub TLS timeout is a network flake (the S13-01b log)" \
  'flake "ERROR: failed to solve: node:24-trixie-slim: failed to resolve source metadata for docker.io/library/node:24-trixie-slim: Get \"https://registry-1.docker.io/v2/\": net/http: TLS handshake timeout"'
check "ANSI colours do not hide it" 'flake "$(printf "\033[31mi/o timeout\033[0m")"'
check "npm ECONNRESET is a network flake" 'flake "npm error code ECONNRESET"'
check "a TypeScript error is not" '! flake "src/a.ts(3,1): error TS2322: Type string is not assignable to type number"'
check "a heap OOM is not (the code can cause it)" '! flake "FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory"'
check "a lint rule failure is not" '! flake "  12:5  error  Unexpected any  @typescript-eslint/no-explicit-any"'

# a command that fails with a flake N times, then passes
mk() { printf '#!/usr/bin/env bash\nn=$(cat "%s/n" 2>/dev/null || echo 0); echo $((n+1)) > "%s/n"\nif [ "$n" -lt %s ]; then echo "TLS handshake timeout"; exit 1; fi\necho fine\n' "$T" "$T" "$1" > "$T/cmd"; chmod +x "$T/cmd"; rm -f "$T/n"; }
mk 2; : > "$T/log1"; cook2_net_retry "$T/log1" trunc "$T/cmd" 2>/dev/null; rc=$?
check "two flakes then success: passes after 2 retries" '[ "$rc" = 0 ] && [ "$(cat "$T/n")" = 3 ] && grep -q fine "$T/log1"'
mk 9; : > "$T/log2"; cook2_net_retry "$T/log2" trunc "$T/cmd" 2>/dev/null; rc=$?
check "a permanent flake gives up after 3 runs (1 + 2 retries) and returns the failure" '[ "$rc" = 1 ] && [ "$(cat "$T/n")" = 3 ]'
check "the log keeps the last attempt only in trunc mode" '[ "$(grep -c "TLS handshake timeout" "$T/log2")" = 1 ]'

printf '#!/usr/bin/env bash\necho "error TS2322: bad"; echo x >> "%s/m"; exit 1\n' "$T" > "$T/code"; chmod +x "$T/code"; rm -f "$T/m"
: > "$T/log3"; cook2_net_retry "$T/log3" append "$T/code" 2>/dev/null; rc=$?
check "a real code failure is NOT retried" '[ "$rc" = 1 ] && [ "$(wc -l < "$T/m" | tr -d " ")" = 1 ]'
: > "$T/log4"; echo before > "$T/log4"; cook2_net_retry "$T/log4" append "$T/code" 2>/dev/null
check "append mode keeps earlier content" 'head -1 "$T/log4" | grep -q before'
COOK2_NET_RETRIES=0 mk 9; : > "$T/log5"; COOK2_NET_RETRIES=0 cook2_net_retry "$T/log5" trunc "$T/cmd" 2>/dev/null
check "COOK2_NET_RETRIES=0 turns retries off" '[ "$(cat "$T/n")" = 1 ]'

# verify.sh: a network flake in a red stage exits 2 (not handed to the implementer), a code failure exits 1
check "verify.sh red() maps a network flake to exit 2" 'grep -q "cook2_net_flake \"\$2\"; then echo \"VERIFY: fail \$1 (network" "$HERE/verify.sh"'
check "verify.sh light mode retries gen, fmt, lint and migrate" '[ "$(grep -c "cook2_net_retry" "$HERE/verify.sh")" = 4 ]'
[ "$fails" = 0 ] && echo "all ok" || { echo "$fails failed"; exit 1; }
