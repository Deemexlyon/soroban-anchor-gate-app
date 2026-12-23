#!/usr/bin/env bash
# Offline tests for verify_contract_parity.sh, using a stub Stellar CLI.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
id=CBIHLECKLMXYK6FPHSGGVYF6AHNFRHR3T5EIFIS3PFQDFKDQWNR25PHT

cat >"$work/stellar" <<'STUB'
#!/usr/bin/env bash
[ "${STUB_FAIL:-}" != 1 ] || exit 1
while [ $# -gt 0 ]; do
  [ "$1" != --out-file ] || out=$2
  shift
done
cp "$STUB_DEPLOYED" "$out"
STUB
chmod +x "$work/stellar"
printf 'wasm-one' >"$work/local.wasm"
printf 'wasm-one' >"$work/same.wasm"
printf 'wasm-two' >"$work/other.wasm"

check() {
  local label=$1 want=$2 got=0
  shift 2
  PATH="$work:$PATH" "$here/verify_contract_parity.sh" "$@" >"$work/out" 2>&1 || got=$?
  if [ "$got" != "$want" ]; then
    echo "not ok - $label (exit $got, want $want)" >&2
    cat "$work/out" >&2
    exit 1
  fi
  echo "ok - $label"
}

unset SOROBAN_CONTRACT_ID
export STUB_DEPLOYED="$work/same.wasm"
check "identical bytecode matches" 0 --contract-id "$id" --wasm "$work/local.wasm"
STUB_DEPLOYED="$work/other.wasm" check "different bytecode is a mismatch" 1 --contract-id "$id" --wasm "$work/local.wasm"
STUB_FAIL=1 check "fetch failure is not a mismatch" 2 --contract-id "$id" --wasm "$work/local.wasm"
check "missing contract id" 2 --wasm "$work/local.wasm"
check "malformed contract id" 2 --contract-id CA --wasm "$work/local.wasm"
check "missing local wasm" 2 --contract-id "$id" --wasm "$work/absent.wasm"
check "unknown option" 2 --nope
check "option without value" 2 --contract-id
