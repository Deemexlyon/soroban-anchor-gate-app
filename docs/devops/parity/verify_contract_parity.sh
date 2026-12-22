#!/usr/bin/env bash
# Check that the contract deployed on a Stellar network is byte-for-byte the
# local release build. Read-only: it never signs or submits a transaction.
#
# Usage:
#   docs/devops/parity/verify_contract_parity.sh [--contract-id C...] [--network testnet]
#       [--contracts-dir DIR] [--wasm FILE] [--no-build]
#
#   --contract-id    default: $SOROBAN_CONTRACT_ID
#   --network        Stellar CLI network name (default: testnet)
#   --contracts-dir  contract crate to build, for a checkout of another
#                    repository (default: ./contracts)
#   --wasm           compare this file instead of the release build
#   --no-build       use the existing build output
#
# Exit status: 0 match, 1 mismatch, 2 could not verify.
set -euo pipefail

die() {
  echo "parity: $*" >&2
  exit 2
}

root=$(cd "$(dirname "$0")/../../.." && pwd)
contract_id=${SOROBAN_CONTRACT_ID:-}
network=testnet
contracts_dir="$root/contracts"
wasm=""
build=1

while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) build=0; shift; continue ;;
    --contract-id | --network | --contracts-dir | --wasm) ;;
    -h | --help) sed -n '2,/^set /{/^#/p}' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  [ $# -ge 2 ] || die "missing value for $1"
  case "$1" in
    --contract-id) contract_id=$2 ;;
    --network) network=$2 ;;
    --contracts-dir) contracts_dir=$2 ;;
    --wasm) wasm=$2; build=0 ;;
  esac
  shift 2
done

[ -n "$contract_id" ] || die "set --contract-id or SOROBAN_CONTRACT_ID"
[[ "$contract_id" =~ ^C[A-Z2-7]{55}$ ]] || die "not a contract id: $contract_id"

cli=$(command -v stellar || command -v soroban) || die "stellar (or soroban) CLI not found"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum not found"

if [ -z "$wasm" ]; then
  if [ "$build" = 1 ]; then
    command -v cargo >/dev/null 2>&1 || die "cargo not found"
    (cd "$contracts_dir" && cargo build --locked --target wasm32-unknown-unknown --release) ||
      die "release build failed"
  fi
  wasm="${CARGO_TARGET_DIR:-$contracts_dir/target}/wasm32-unknown-unknown/release/soroban_anchor_escrow.wasm"
fi
[ -s "$wasm" ] || die "local WASM not found: $wasm"

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
"$cli" contract fetch --id "$contract_id" --network "$network" --out-file "$tmp/deployed.wasm" ||
  die "could not fetch the deployed contract"
[ -s "$tmp/deployed.wasm" ] || die "fetched contract is empty"

local_hash=$(sha256sum <"$wasm" | cut -d' ' -f1)
deployed_hash=$(sha256sum <"$tmp/deployed.wasm" | cut -d' ' -f1)
echo "contract: $contract_id ($network)"
echo "local:    $local_hash"
echo "deployed: $deployed_hash"

if cmp -s "$wasm" "$tmp/deployed.wasm"; then
  echo "MATCH"
else
  echo "MISMATCH"
  exit 1
fi
