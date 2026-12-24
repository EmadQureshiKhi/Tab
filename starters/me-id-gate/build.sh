#!/usr/bin/env bash
# Builds this contract into artifacts/<name>.wasm, ready to store on ME Network.
#
# ME Hub runs wasmd 0.43 with wasmvm 1.4.1, and that shapes every step:
#  1. Rust 1.81.0 only. Newer compilers emit bulk-memory and reference-types
#     instructions, which wasmvm 1.4.1 rejects.
#  2. wasm-opt with --signext-lowering, because the standard library that comes
#     with Rust 1.81 has sign-extension instructions, which it rejects too.
#  3. No float instruction may remain: the chain refuses the upload with "Float
#     operator detected". Usual causes: f32 or f64 in a message, and
#     #[serde(untagged)] or #[serde(flatten)].
#  4. cosmwasm-check 1.5.8, with the features the chain has (up to cosmwasm_1_4).
#
# It installs nothing outside this folder: wasm-opt (binaryen 132.0.0 from npm,
# checked against a pinned SHA-256) and cosmwasm-check go into .tools/ on the
# first run. You need rustup with Rust 1.81.0, node 20 or newer, curl and tar.
#
# Usage: ./build.sh
# Env:   WASM_OPT, COSMWASM_CHECK   paths to use instead of the ones in .tools/
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
RUST="1.81.0"
CAPABILITIES="iterator,staking,stargate,cosmwasm_1_1,cosmwasm_1_2,cosmwasm_1_3,cosmwasm_1_4"
BINARYEN="132.0.0"
BINARYEN_SHA256="6543555fb29bb92548f325c7dc18e9ab7dbb1215edda25993d1e3f71d85b8618"

fail() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" > /dev/null || fail "$1 not found: $2"; }
sha256() { if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

# ---------------------------------------------------------------- tools
need rustup "see https://rustup.rs"
targets="$(rustup target list --installed --toolchain "$RUST" 2> /dev/null || true)"
grep -q wasm32-unknown-unknown <<< "$targets" \
  || fail "run: rustup toolchain install $RUST --target wasm32-unknown-unknown"

wasm_opt=("${WASM_OPT:-}")
if [ -z "${WASM_OPT:-}" ]; then
  need node "wasm-opt runs on node 20 or newer (or set WASM_OPT)"
  dir=".tools/binaryen-$BINARYEN"
  if [ ! -f "$dir/bin/wasm-opt" ]; then
    echo "==> wasm-opt (binaryen $BINARYEN) into .tools/"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    curl --fail --location --silent --show-error --output "$tmp/binaryen.tgz" \
      "https://registry.npmjs.org/binaryen/-/binaryen-$BINARYEN.tgz"
    [ "$(sha256 "$tmp/binaryen.tgz" | cut -d' ' -f1)" = "$BINARYEN_SHA256" ] \
      || fail "the binaryen download does not match its pinned SHA-256"
    tar -xzf "$tmp/binaryen.tgz" -C "$tmp" package/LICENSE package/bin/wasm-opt package/bin/package.json
    mkdir -p .tools
    rm -rf "$dir"
    mv "$tmp/package" "$dir"
  fi
  wasm_opt=(node "$dir/bin/wasm-opt")
fi

check="${COSMWASM_CHECK:-.tools/bin/cosmwasm-check}"
if [ ! -x "$check" ]; then
  echo "==> cosmwasm-check 1.5.8 into .tools/ (a few minutes, once)"
  cargo "+$RUST" install --quiet --locked --root .tools cosmwasm-check --version 1.5.8
fi

# ---------------------------------------------------------------- build
name="$(sed -n 's/^name = "\(.*\)"$/\1/p' Cargo.toml | head -1)"
lib="${name//-/_}"
echo "==> $name"

# Panic messages carry source paths. Shorten the ones of this machine, so the
# contract does not publish your home folder. The last match wins, so the
# longer paths come last. (In Tab's repository, me-id is under ../..)
flags=(-C link-arg=-s
  "--remap-path-prefix=$HOME=/home"
  "--remap-path-prefix=$(cd ../.. && pwd)=/repo"
  "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  "--remap-path-prefix=$(rustc "+$RUST" --print sysroot)=/rust"
  "--remap-path-prefix=$PWD=/src")
CARGO_ENCODED_RUSTFLAGS="$(printf '%s\x1f' "${flags[@]}")"
export CARGO_ENCODED_RUSTFLAGS="${CARGO_ENCODED_RUSTFLAGS%$'\x1f'}"
cargo "+$RUST" build --quiet --release --locked --lib --target wasm32-unknown-unknown --target-dir target

mkdir -p artifacts
wasm="artifacts/$lib.wasm"
"${wasm_opt[@]}" -Oz --signext-lowering "target/wasm32-unknown-unknown/release/$lib.wasm" -o "$wasm"

# Into a variable first: with pipefail, grep leaving early would fail the pipe.
wat="$("${wasm_opt[@]}" --print "$wasm")"
if grep -qE '\((f32|f64)\.[a-z]' <<< "$wat"; then
  fail "$wasm has float instructions; ME Hub will refuse it (see step 3 above)"
fi
"$check" --available-capabilities "$CAPABILITIES" "$wasm"
echo "$(wc -c < "$wasm" | tr -d ' ') bytes, SHA-256 $(sha256 "$wasm" | cut -d' ' -f1)"
