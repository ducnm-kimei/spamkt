#!/usr/bin/env bash
# Tests of scripts/cpuset-guard.sh --classify and the lane-1 log path of scripts/cook-local-ci.sh (no Docker): make hooks-test.
set -u
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
G="$HERE/cpuset-guard.sh"
fails=0
check() { # $1 mode, $2 name, $3 expected set
  local got; got=$(SPA_CPUS_ISO= SPA_CPUS_GATE= SPA_CPUS_LANES= bash "$G" --classify "$1" "$2")
  if [ "$got" = "$3" ]; then echo "ok   $1 $2 -> ${3:-<none>}"; else echo "FAIL $1 $2 -> '${got}', want '${3}'"; fails=$((fails + 1)); fi
}
check parallel spa-localci-ab12cd-l1-postgres-1       0,1,6,7
check parallel spa-localci-ab12cd-l1-tools-run-0f3a9e 0,1,6,7
check parallel spa-localci-ab12cd-postgres-1          2,3,4,8,9
check parallel spa-localci-ab12cd-tools-run-1a2b3c    2,3,4,8,9
check parallel spa-localci-ab12cd-1234abc-api-1       2,3,4,8,9
check normal   spa-localci-ab12cd-postgres-1          0,1,6,7,2,3,4,8,9
check normal   spa-localci-ab12cd-l1-postgres-1       0,1,6,7
check parallel spamkt-cook2-s8-03-postgres-1          5,10,11
check normal   spamkt-cook2-s8-postgres-1             5,10,11
check parallel spamkt-postgres-1                      ""
check parallel spamkt-cpuset-tools-run-1              ""
check parallel wcrm-localci-iso1-postgres-1           ""
check parallel wcrm-cook2-s20-12-valkey-1             ""
# Lane 1 must not log under .test-tmp: lane 2's test-sql removes the whole .test-tmp while lane 1 still writes (PR #1401).
if grep -E 'TEST_LOG_DIR=[^ ]*\.test-tmp' "$HERE/cook-local-ci.sh" | grep -q 'l1'; then
  echo "FAIL cook-local-ci.sh: lane 1 logs under .test-tmp"; fails=$((fails + 1))
else echo "ok   lane 1 logs outside .test-tmp"; fi
# Bad arguments are refused.
bash "$G" watch bogus 1 >/dev/null 2>&1; [ $? -eq 2 ] && echo "ok   watch refuses a bad mode" || { echo "FAIL watch accepted a bad mode"; fails=$((fails + 1)); }
bash "$G" watch parallel abc >/dev/null 2>&1; [ $? -eq 2 ] && echo "ok   watch refuses a bad pid" || { echo "FAIL watch accepted a bad pid"; fails=$((fails + 1)); }
[ "$fails" -eq 0 ] && echo "cpuset-guard.test.sh: all passed" || { echo "cpuset-guard.test.sh: $fails failed"; exit 1; }
