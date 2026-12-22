#!/usr/bin/env bash
# Offline tests for sonar_gate.sh, using a stub curl.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

cat >"$work/curl" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
[ -n "$STUB_BODY" ] || exit 22
printf '%s' "$STUB_BODY"
STUB
chmod +x "$work/curl"

body() {
  printf '{"component":{"measures":[{"metric":"new_security_rating","period":{"value":"%s"}},{"metric":"new_maintainability_rating","periods":[{"value":"%s"}]}]}}' "$1" "$2"
}

check() {
  local label=$1 want=$2 response=$3 got=0
  STUB_BODY=$response SONAR_TOKEN=stub PATH="$work:$PATH" "$here/sonar_gate.sh" >/dev/null 2>&1 || got=$?
  [ "$got" = "$want" ] || { echo "not ok - $label (exit $got, want $want)" >&2; exit 1; }
  echo "ok - $label"
}

check "A and A passes" 0 "$(body 1.0 1.0)"
check "security below A fails" 1 "$(body 2.0 1.0)"
check "maintainability below A fails" 1 "$(body 1.0 3.0)"
check "no new code passes" 0 '{"component":{"measures":[]}}'
check "API failure fails closed" 1 ""
check "error payload fails closed" 1 '{"errors":[{"msg":"not found"}]}'
