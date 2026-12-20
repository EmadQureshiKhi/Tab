#!/usr/bin/env bash
# Rebuilds an earlier contract code of Tab from its exact source and compares
# the bytes with the recorded hash and with the code stored on chain.
#
# The contracts that run today are rebuilt from this checkout (build.sh, or
# build-in-docker.sh --check). The codes they replaced, and the probe, were
# stored from earlier source, kept under the git tag `contract-sources`: one
# folder per build, and codes.tsv naming each code id's network, contract,
# SHA-256 and folder.
#
# Usage: contracts/scripts/rebuild-code.sh <code id>
#        contracts/scripts/rebuild-code.sh --list
# Env:   KEEP=1 keeps the rebuilt source directory and prints where it is.
set -euo pipefail

TAG="contract-sources"
SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPTS/../.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPTS/lib.sh"

fail() { echo "error: $*" >&2; exit 1; }

[ "$#" -eq 1 ] || fail "usage: contracts/scripts/rebuild-code.sh <code id> | --list"
git -C "$REPO_DIR" rev-parse --quiet --verify "refs/tags/$TAG" > /dev/null \
  || git -C "$REPO_DIR" fetch --quiet origin "refs/tags/$TAG:refs/tags/$TAG" \
  || fail "the tag $TAG is not in this clone; run: git fetch origin tag $TAG"

codes="$(git -C "$REPO_DIR" show "$TAG:codes.tsv")"
if [ "$1" = "--list" ]; then
  echo "$codes"
  exit 0
fi

row="$(awk -F'\t' -v id="$1" 'NR > 1 && $1 == id' <<<"$codes")"
[ -n "$row" ] || fail "code $1 is not an earlier build; today's contracts are rebuilt with contracts/scripts/build.sh and listed in deploy/checksums.txt (--list shows the earlier ones)"
IFS=$'\t' read -r code network contract want folder <<<"$row"

# The build remaps its own directory, so where this lands does not reach the
# bytes. Resolved, because macOS's temporary directory is behind a symlink.
work="$(cd "$(mktemp -d)" && pwd -P)"
[ "${KEEP:-}" = 1 ] || trap 'rm -rf "$work"' EXIT
git -C "$REPO_DIR" archive "$TAG:$folder" | tar -x -C "$work"
echo "==> code $code ($network, $contract) from $TAG:$folder"

# The tools this checkout already has are found first, as build.sh does.
check="${COSMWASM_CHECK:-$(find_tool "$REPO_DIR" bin/cosmwasm-check || command -v cosmwasm-check || true)}"
[ -n "$check" ] || fail "cosmwasm-check not found; run: cargo +1.81.0 install --locked --root $(shared_tools_dir "$REPO_DIR") cosmwasm-check --version 1.5.8"
export COSMWASM_CHECK="$check"
bash "$work/contracts/scripts/build.sh" "$contract"
got="$(sha256 < "$work/contracts/artifacts/${contract//-/_}.wasm" | cut -d' ' -f1)"
[ "${KEEP:-}" != 1 ] || echo "source kept in $work"

echo "rebuilt  $got"
echo "recorded $want"
[ "$got" = "$want" ] || fail "the rebuilt bytes differ from the recorded hash"

case "$network" in
  mainnet) rest="http://118.175.0.247:11317" ;;
  testnet) rest="https://beta-hub-1317.explorer-testnet.me" ;;
  *) fail "unknown network $network" ;;
esac
chain="$(curl -fsS --max-time 30 "$rest/cosmwasm/wasm/v1/code/$code" 2> /dev/null | sed -n 's/.*"data_hash" *: *"\([0-9A-Fa-f]\{64\}\)".*/\1/p' | tr 'A-F' 'a-f' || true)"
if [ -z "$chain" ]; then
  echo "the node did not answer, so the chain was not compared; the recorded hash matches"
elif [ "$chain" = "$want" ]; then
  echo "on chain $chain"
  echo "code $code on $network is this source, byte for byte"
else
  fail "the chain stores $chain for code $code"
fi
