#!/usr/bin/env bash
# Tests of cook2_login_fp / cook2_account_login_note (cook2-lib.sh): the warning when this shell's Claude login is not the login
# of the pinned config dir (S22-01, 17/12/2026). A fake `claude` stands in; no network, no model call.
#   bash scripts/cook2-account.test.sh   (exit 0 = pass)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0; check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
eval "$(sed -n '/^cook2_login_fp()/,/^}/p;/^cook2_account_login_note()/,/^}/p' "$HERE/cook2-lib.sh")"
mkdir -p "$T/bin"
cat > "$T/bin/claude" <<'FAKE'
#!/usr/bin/env bash
# `claude auth status`: the login behind CLAUDE_CONFIG_DIR=/pin is the old one, anything else the new one
[ "$1 $2" = "auth status" ] || exit 64
case "${CLAUDE_CONFIG_DIR:-}" in
  /pin) echo '{"loggedIn": true, "loginExpiresAt": "2027-01-15T18:37:58.568Z", "email": "old@example.invalid"}' ;;
  /out) echo '{"loggedIn": false}' ;;
  /same) echo '{"loggedIn": true, "loginExpiresAt": "2027-01-15T03:15:55.480Z"}' ;;
  *) echo '{"loggedIn": true, "loginExpiresAt": "2027-01-15T03:15:55.480Z", "email": "new@example.invalid"}' ;;
esac
FAKE
chmod +x "$T/bin/claude"; export PATH="$T/bin:$PATH"; unset CLAUDE_CONFIG_DIR

check "fingerprint of the pinned dir is its own expiry stamp" '[ "$(cook2_login_fp /pin)" = "2027-01-15T18:37:58.568Z" ]'
check "fingerprint of this shell's default login" '[ "$(cook2_login_fp "")" = "2027-01-15T03:15:55.480Z" ]'
check "not logged in is -" '[ "$(cook2_login_fp /out)" = - ]'
note=$(cook2_account_login_note /pin)
check "a pin that is another login than this shell warns" 'printf "%s" "$note" | grep -q "different login"'
check "the warning tells both ways out" 'printf "%s" "$note" | grep -q "CLAUDE_CONFIG_DIR=/pin claude" && printf "%s" "$note" | grep -q "cook2-account.sh switch"'
check "the warning never prints an email" '! printf "%s" "$note" | grep -q "example.invalid"'
check "same login: silent" '[ -z "$(cook2_account_login_note /same)" ]'
check "no pin: silent" '[ -z "$(cook2_account_login_note "")" ]'
check "pin not logged in: silent (another problem, not this one)" '[ -z "$(cook2_account_login_note /out)" ]'
check "cook2-account.sh status calls it right after the pin line" 'awk "/pinned account:/{a=NR} /cook2_account_login_note/{b=NR} END{exit !(a&&b&&b==a+1)}" "$HERE/cook2-account.sh"'
[ "$fails" = 0 ] && echo "all ok" || { echo "$fails failed"; exit 1; }
