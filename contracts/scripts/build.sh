#!/usr/bin/env bash
# Builds every contract in contracts/contracts/ into an optimised, checked wasm
# in contracts/artifacts/, and writes their SHA-256 sums to deploy/checksums.txt:
# the lines of the artifacts it built are replaced, every other line is kept
# (--prune drops them), and the file stays sorted by artifact name.
#
# ME Hub runs wasmd 0.43 with wasmvm 1.4.1, which shapes every step:
#  1. Rust 1.81.0 only: newer compilers emit bulk-memory and reference-types
#     instructions that wasmvm 1.4.1 rejects.
#  2. wasm-opt -Oz with --signext-lowering, so no sign-extension ops remain.
#     tab-book, the largest, also builds its dependencies at opt-level "z"
#     (contracts/Cargo.toml sets it for tab-book's own crate) and runs
#     wasm-opt's passes until they change nothing more (--converge): see
#     SIZE_DEPS_CONTRACTS below.
#  3. No float instruction may remain: the chain refuses the upload
#     ("Float operator detected"), so the build fails here instead.
#  4. cosmwasm-check 1.5.8 against the chain's capability set (up to cosmwasm_1_4).
#
# The bytes do not depend on the host: macOS arm64, Linux arm64 and Linux x86_64
# give the same artifacts, and CI checks a Linux x86_64 build against
# deploy/checksums.txt (scripts/build-in-docker.sh --check). What makes it so:
#  - paths: the repo, CARGO_HOME and the toolchain are remapped to fixed
#    prefixes, and the build fails if a host path still reaches an artifact;
#  - rustc: scripts/rustc-wrapper.sh replaces cargo's host-dependent
#    `-C metadata` on wasm32 crates, and caller overrides of cargo and rustc
#    settings are cleared;
#  - wasm-opt: scripts/wasm-opt.sh, binaryen 132.0.0 from npm, pinned by SHA-256.
#
# Tools: cosmwasm-check and wasm-opt are looked up in this checkout's .tools/,
# then, in a linked git worktree, in the main checkout's.
#
# Usage: contracts/scripts/build.sh [--prune] [contract-name ...]   (default: all)
# Env:   JOBS (cargo parallelism, default 4), ARTIFACTS_DIR, CHECKSUMS_FILE,
#        WASM_TARGET_DIR (cargo target root, default contracts/target/wasm),
#        COSMWASM_CHECK, BINARYEN_DIR (see scripts/wasm-opt.sh)
set -euo pipefail

CONTRACTS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$CONTRACTS_DIR/.." && pwd)"
SCRIPTS="$CONTRACTS_DIR/scripts"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPTS/lib.sh"
# Overridable so a check build can go to a scratch place without touching the
# deployed artifacts or the tracked checksums.
ARTIFACTS="${ARTIFACTS_DIR:-$CONTRACTS_DIR/artifacts}"
CHECKSUMS="${CHECKSUMS_FILE:-$REPO_DIR/deploy/checksums.txt}"
TOOLCHAIN="1.81.0"
CAPABILITIES="iterator,staking,stargate,cosmwasm_1_1,cosmwasm_1_2,cosmwasm_1_3,cosmwasm_1_4"
JOBS="${JOBS:-4}"
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"

fail() { echo "error: $*" >&2; exit 1; }

prune=keep
names=()
for arg in "$@"; do
  case "$arg" in
    --prune) prune=prune ;;
    -*) fail "unknown option $arg" ;;
    *) names+=("$arg") ;;
  esac
done

# wasm-opt: the pinned, host-independent one, installed on first use.
WASM_OPT="$SCRIPTS/wasm-opt.sh"
WASM_OPT_FLAGS=(-Oz --signext-lowering)
"$WASM_OPT" --version > /dev/null

# cosmwasm-check 1.5.8: the .tools/ install first, then PATH.
if [ -z "${COSMWASM_CHECK:-}" ]; then
  COSMWASM_CHECK="$(find_tool "$REPO_DIR" bin/cosmwasm-check || command -v cosmwasm-check || true)"
fi
[ -n "$COSMWASM_CHECK" ] && [ -x "$COSMWASM_CHECK" ] \
  || fail "cosmwasm-check not found; run: cargo +$TOOLCHAIN install --locked --root $(shared_tools_dir "$REPO_DIR") cosmwasm-check --version 1.5.8"
# Outputs are captured before grepping: with pipefail, `cmd | grep -q` can fail
# when grep exits early and cmd dies of SIGPIPE.
CHECK_VERSION="$("$COSMWASM_CHECK" --version)"
grep -q '1\.5\.8' <<<"$CHECK_VERSION" || fail "cosmwasm-check must be 1.5.8, got: $CHECK_VERSION"

TARGETS="$(rustup target list --installed --toolchain "$TOOLCHAIN")"
grep -q wasm32-unknown-unknown <<<"$TARGETS" \
  || fail "missing target; run: rustup target add wasm32-unknown-unknown --toolchain $TOOLCHAIN"

# ---------------------------------------------------------------- host-independent rustc
# Settings from the caller's environment would change the bytes: clear them.
unset RUSTC RUSTC_WORKSPACE_WRAPPER CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS \
  CARGO_BUILD_RUSTC CARGO_BUILD_RUSTC_WRAPPER CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER \
  CARGO_BUILD_TARGET CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS \
  CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER
while read -r var; do unset "$var"; done < <(compgen -e | grep '^CARGO_PROFILE_' || true)
export CARGO_INCREMENTAL=0
export RUSTC_WRAPPER="$SCRIPTS/rustc-wrapper.sh"

SYSROOT="$(rustc "+$TOOLCHAIN" --print sysroot)"
case "$REPO_DIR$CARGO_HOME$SYSROOT" in
  *[[:space:]]*) fail "the repo, CARGO_HOME and the toolchain must live at paths without spaces" ;;
esac
# rustc applies the last matching prefix, so the more specific ones come later.
export RUSTFLAGS="-C link-arg=-s --remap-path-prefix=$REPO_DIR=/src --remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$SYSROOT=/toolchain"

# cargo does not rebuild when only RUSTC_WRAPPER changes, so crates compiled
# without this wrapper, or by an older version of it, must never share the
# target dir: it is keyed by the wrapper's hash.
WRAPPER_HASH="$(sha256 < "$RUSTC_WRAPPER" | cut -c1-12)"
export CARGO_TARGET_DIR="${WASM_TARGET_DIR:-$CONTRACTS_DIR/target/wasm}/$WRAPPER_HASH"

# Fails if a host path reached the artifact: its bytes would then depend on
# where the repo, CARGO_HOME or the toolchain live.
check_no_host_paths() {
  local wasm="$1" path
  for path in "$REPO_DIR" "$CARGO_HOME" "$SYSROOT" "$HOME"; do
    [ "${#path}" -gt 1 ] || continue
    if grep -a -F -q -- "$path/" "$wasm"; then
      fail "$wasm contains the host path $path/"
    fi
  done
}

# Optimises one raw wasm into an artifact and runs every check on it; the
# artifact's line in the checksum file is then rewritten.
built=()
optimise_and_check() {
  local raw="$1" out="$2" wat="${2%.wasm}.wat" flags=("${WASM_OPT_FLAGS[@]}")
  [ "${3:-}" = converge ] && flags+=(--converge)
  "$WASM_OPT" "${flags[@]}" "$raw" -o "$out"

  "$WASM_OPT" --print "$out" > "$wat"
  if grep -qE '\((f32|f64)\.[a-z]' "$wat"; then
    fail "$out contains float instructions; ME Hub will refuse to store it"
  fi
  rm -f "$wat"

  check_no_host_paths "$out"
  "$COSMWASM_CHECK" --available-capabilities "$CAPABILITIES" "$out"
  echo "    $(wc -c < "$out" | tr -d ' ') bytes"
  built+=("$out")
}

# ---------------------------------------------------------------- contracts
if [ "${#names[@]}" -eq 0 ]; then
  for dir in "$CONTRACTS_DIR"/contracts/*/; do
    [ -f "$dir/Cargo.toml" ] || continue
    names+=("$(basename "$dir")")
  done
fi
[ "${#names[@]}" -gt 0 ] || fail "no contracts found"

mkdir -p "$ARTIFACTS"

# Contracts whose dependencies (crates.io and our own packages) build at
# opt-level "z" as well, through cargo --config for that build only, so every
# other contract keeps its bytes and its gas. tab-book needs it to stay under
# wasmd's 819,200-byte upload limit: with its dependencies at opt-level 3 it
# was 831,221 bytes, at "z" 825,960 (contract version 2, before any feature
# was cut). Their wasm-opt run also repeats its passes until they change
# nothing (--converge, about 360 bytes on tab-book). Both settings are part
# of the build, so they are as reproducible as the rest; opt-level "z" costs
# some gas in the dependencies' code.
SIZE_DEPS_CONTRACTS=(tab-book)
SIZE_DEPS_PACKAGES=('"*"' tab-types tab-limit me-id)
size_deps_config() {
  local contract="$1" wanted package
  for wanted in "${SIZE_DEPS_CONTRACTS[@]}"; do
    [ "$wanted" = "$contract" ] || continue
    for package in "${SIZE_DEPS_PACKAGES[@]}"; do
      printf '%s\n' --config "profile.release.package.$package.opt-level=\"z\""
    done
  done
}

for name in "${names[@]}"; do
  [ -f "$CONTRACTS_DIR/contracts/$name/Cargo.toml" ] || fail "no contract named $name"
  lib="${name//-/_}"
  echo "==> $name"
  (
    cd "$CONTRACTS_DIR"
    extra=()
    while IFS= read -r arg; do extra+=("$arg"); done < <(size_deps_config "$name")
    cargo "+$TOOLCHAIN" build -q --release --locked --lib \
      --target wasm32-unknown-unknown -p "$name" -j "$JOBS" "${extra[@]+"${extra[@]}"}"
  )
  converge=""
  for wanted in "${SIZE_DEPS_CONTRACTS[@]}"; do
    [ "$wanted" = "$name" ] && converge=converge
  done
  optimise_and_check "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/$lib.wasm" "$ARTIFACTS/$lib.wasm" "$converge"
done

# ---------------------------------------------------------------- curation multisig: begin
# Curation is the stock cw3-fixed-multisig 1.1.2 from crates.io with none of
# our code, built on a full run (no contract names) into
# artifacts/cw3_fixed_multisig.wasm. contracts/curation/ is a tiny workspace of
# its own that depends on it (see its Cargo.toml); its [profile.release] and
# every package of its Cargo.lock must match this workspace's, so it builds
# from the crates the multi-tests ran, with this script's wrapper, target dir
# and remaps. The artifact is the crates.io source built with our toolchain,
# so its hash differs from upstream release artifacts.
full_run=1
for arg in "$@"; do
  case "$arg" in -*) ;; *) full_run=0 ;; esac
done
if [ "$full_run" = 1 ]; then
  echo "==> cw3-fixed-multisig 1.1.2 (curation, crates.io source)"
  curation_dir="$CONTRACTS_DIR/curation"
  release_profile() {
    awk '/^\[profile\.release\]/ { keep = 1; print; next } /^\[/ { keep = 0 } keep && NF && !/^#/' "$1"
  }
  [ "$(release_profile "$CONTRACTS_DIR/Cargo.toml")" = "$(release_profile "$curation_dir/Cargo.toml")" ] \
    || fail "contracts/curation/Cargo.toml's [profile.release] differs from contracts/Cargo.toml's"
  # One line per package: name, version, source and checksum.
  lock_packages() {
    awk '/^\[\[package\]\]/ { if (p != "") print p; p = ""; next }
         /^(name|version|source|checksum) = / { p = p $0 " " }
         END { if (p != "") print p }' "$1" | LC_ALL=C sort
  }
  unpinned="$(LC_ALL=C comm -23 \
    <(lock_packages "$curation_dir/Cargo.lock" | grep -v '^name = "tab-curation-build" ') \
    <(lock_packages "$CONTRACTS_DIR/Cargo.lock"))"
  [ -z "$unpinned" ] || fail "contracts/curation/Cargo.lock differs from contracts/Cargo.lock in: $unpinned"
  (
    cd "$curation_dir"
    cargo "+$TOOLCHAIN" fetch -q --locked
    cargo "+$TOOLCHAIN" build -q --release --locked --offline --lib \
      --target wasm32-unknown-unknown -p cw3-fixed-multisig -j "$JOBS"
  )
  curation_wasm="$ARTIFACTS/cw3_fixed_multisig.wasm"
  optimise_and_check "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/cw3_fixed_multisig.wasm" "$curation_wasm"
  curation_wat="$("$WASM_OPT" --print "$curation_wasm")"
  for entry in instantiate execute query; do
    grep -q "(export \"$entry\"" <<<"$curation_wat" || fail "$curation_wasm does not export $entry"
  done
  # Our sources appear as contracts/<crate>/src/... or packages/<crate>/src/...
  if LC_ALL=C grep -a -q -E '(^|[^A-Za-z0-9_.-])(contracts|packages)/[A-Za-z0-9_-]+/src/' "$curation_wasm"; then
    fail "$curation_wasm contains a source path of this repository"
  fi
fi
# ---------------------------------------------------------------- curation multisig: end

# One line per artifact, `shasum -c` format: the built ones rewritten, the
# others kept unless --prune.
mkdir -p "$(dirname "$CHECKSUMS")"
update_checksums "$CHECKSUMS" "$prune" ${built[@]+"${built[@]}"}
echo "==> $CHECKSUMS"
cat "$CHECKSUMS"
