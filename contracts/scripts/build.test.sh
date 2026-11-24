#!/usr/bin/env bash
# Tests for the contract build's helpers: rustc-wrapper.sh (against a stand-in
# rustc that prints its arguments one per line), the checksum file update and
# the tools lookup in lib.sh. Needs git. Usage: contracts/scripts/build.test.sh
set -euo pipefail

SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPTS/lib.sh"
WRAPPER="$SCRIPTS/rustc-wrapper.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$tmp"' EXIT
RUSTC="$tmp/rustc"
cat > "$RUSTC" <<'FAKE'
#!/bin/sh
printf '%s\n' "$@"
exit "${FAKE_RUSTC_STATUS:-0}"
FAKE
chmod +x "$RUSTC"

failures=0
expect() {
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    printf 'FAIL %s\n  expected: %s\n  actual:   %s\n' "$1" "$2" "$3"
    failures=$((failures + 1))
  fi
}

# ---------------------------------------------------------------- rustc-wrapper.sh

# A cargo-style wasm32 compile of package $1 at version $2; the rest of the
# arguments are appended. Host-dependent parts (paths, cargo's metadata and
# file suffix) come from HOST.
compile() {
  local name="$1" version="$2"
  shift 2
  CARGO_PKG_NAME="$name" CARGO_PKG_VERSION="$version" "$WRAPPER" "$RUSTC" \
    --crate-name "${name//-/_}" --edition=2021 "/$HOST/src/lib.rs" \
    --crate-type lib -C opt-level=3 -C "metadata=cargo$HOST" -C "extra-filename=-$HOST" \
    --out-dir "/$HOST/deps" --target wasm32-unknown-unknown -L "dependency=/$HOST/deps" \
    --extern "serde=/$HOST/deps/libserde-$HOST.rlib" "$@"
}
metadata() { compile "$@" | grep '^metadata=' || true; }

HOST=mac
mac="$(metadata serde 1.0.230 --cfg 'feature="derive"' --cfg 'feature="std"')"
HOST=linux
linux="$(metadata serde 1.0.230 --cfg 'feature="derive"' --cfg 'feature="std"')"
expect "the value no longer depends on the host" "$mac" "$linux"
expect "the value is 16 hex digits" 1 "$(grep -Ec '^metadata=[0-9a-f]{16}$' <<<"$mac")"

expect "cfg order does not matter" "$mac" \
  "$(metadata serde 1.0.230 --cfg 'feature="std"' --cfg 'feature="derive"')"
differs() { if [ "$mac" != "$(metadata "$@")" ]; then echo yes; else echo no; fi; }
expect "another version gets another value" yes "$(differs serde 1.0.231 --cfg 'feature="derive"' --cfg 'feature="std"')"
expect "other features get another value" yes "$(differs serde 1.0.230 --cfg 'feature="std"')"
expect "another package gets another value" yes "$(differs serde-core 1.0.230 --cfg 'feature="derive"' --cfg 'feature="std"')"
expect "other crate types get another value" yes \
  "$(differs serde 1.0.230 --cfg 'feature="derive"' --cfg 'feature="std"' --crate-type cdylib)"

HOST=mac
expect "every other argument passes through in order" \
  "$(compile tab-probe 0.1.0 | sed 's/^metadata=.*/metadata=X/')" \
  "$(CARGO_PKG_NAME=x CARGO_PKG_VERSION=0 "$RUSTC" --crate-name tab_probe --edition=2021 /mac/src/lib.rs \
    --crate-type lib -C opt-level=3 -C metadata=X -C extra-filename=-mac --out-dir /mac/deps \
    --target wasm32-unknown-unknown -L dependency=/mac/deps --extern serde=/mac/deps/libserde-mac.rlib)"

host_args=(--crate-name build_script_build build.rs --crate-type bin -C metadata=keep -C extra-filename=-keep)
expect "a host compile passes through untouched" "$(printf '%s\n' "${host_args[@]}")" \
  "$(CARGO_PKG_NAME=serde CARGO_PKG_VERSION=1.0.230 "$WRAPPER" "$RUSTC" "${host_args[@]}")"

probe_args=(- --crate-name ___ --print=file-names --target=wasm32-unknown-unknown --crate-type bin)
expect "a wasm32 query without metadata passes through untouched" "$(printf '%s\n' "${probe_args[@]}")" \
  "$("$WRAPPER" "$RUSTC" "${probe_args[@]}")"

expect "the --target=wasm32 form is recognised" "$mac" \
  "$(CARGO_PKG_NAME=serde CARGO_PKG_VERSION=1.0.230 "$WRAPPER" "$RUSTC" --crate-name serde --edition=2021 \
    --crate-type lib -C metadata=other --target=wasm32-unknown-unknown \
    --cfg 'feature="derive"' --cfg 'feature="std"' | grep '^metadata=')"

status=0
FAKE_RUSTC_STATUS=3 "$WRAPPER" "$RUSTC" --version > /dev/null || status=$?
expect "rustc's exit status is kept" 3 "$status"

# ---------------------------------------------------------------- update_checksums

sums="$tmp/sums"
mkdir -p "$sums/artifacts"
printf 'b' > "$sums/artifacts/b.wasm"
printf 'a' > "$sums/artifacts/a.wasm"
sum_a="$(sha256 < "$sums/artifacts/a.wasm" | cut -d' ' -f1)"
sum_b="$(sha256 < "$sums/artifacts/b.wasm" | cut -d' ' -f1)"
old="1111111111111111111111111111111111111111111111111111111111111111"
other="2222222222222222222222222222222222222222222222222222222222222222"

update_checksums "$sums/new.txt" keep "$sums/artifacts/b.wasm" "$sums/artifacts/a.wasm"
expect "a new file lists the built artifacts, sorted by name" \
  "$(printf '%s  a.wasm\n%s  b.wasm' "$sum_a" "$sum_b")" "$(cat "$sums/new.txt")"

printf '%s  c.wasm\n%s  b.wasm\n%s  probe.wasm' "$other" "$old" "$old" > "$sums/kept.txt"
update_checksums "$sums/kept.txt" keep "$sums/artifacts/b.wasm"
expect "building one artifact rewrites its line and keeps every other" \
  "$(printf '%s  b.wasm\n%s  c.wasm\n%s  probe.wasm' "$sum_b" "$other" "$old")" "$(cat "$sums/kept.txt")"

printf '%s *a.wasm\n\n%s  z.wasm\n' "$old" "$other" > "$sums/binary.txt"
update_checksums "$sums/binary.txt" keep "$sums/artifacts/a.wasm"
expect "a binary-mode line is replaced, not doubled, and blank lines go" \
  "$(printf '%s  a.wasm\n%s  z.wasm' "$sum_a" "$other")" "$(cat "$sums/binary.txt")"

printf '%s  c.wasm\n%s  b.wasm\n' "$other" "$old" > "$sums/pruned.txt"
update_checksums "$sums/pruned.txt" prune "$sums/artifacts/b.wasm"
expect "prune keeps only the built artifacts" "$sum_b  b.wasm" "$(cat "$sums/pruned.txt")"
expect "no work file is left behind" "artifacts binary.txt kept.txt new.txt pruned.txt" \
  "$(cd "$sums" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' | LC_ALL=C sort | xargs)"

# ---------------------------------------------------------------- tools lookup

git_quiet() { git -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null "$@" > /dev/null 2>&1; }
main="$tmp/tools/main"
git_quiet init "$main"
git_quiet -C "$main" commit --allow-empty -m init
git_quiet -C "$main" worktree add "$tmp/tools/linked"
linked="$tmp/tools/linked"
plain="$tmp/tools/plain"
mkdir -p "$plain"

expect "the main checkout installs into its own .tools" "$main/.tools" "$(shared_tools_dir "$main")"
expect "a linked worktree installs into the main checkout's .tools" "$main/.tools" "$(shared_tools_dir "$linked")"
expect "a directory outside git installs into its own .tools" "$plain/.tools" "$(shared_tools_dir "$plain")"
expect "a tool installed nowhere is not found" "missing" "$(find_tool "$linked" bin/cosmwasm-check || echo missing)"
mkdir -p "$main/.tools/bin" "$main/.tools/binaryen-132.0.0/bin"
touch "$main/.tools/bin/cosmwasm-check" "$main/.tools/binaryen-132.0.0/bin/wasm-opt"
expect "a linked worktree finds the main checkout's tool" "$main/.tools/bin/cosmwasm-check" \
  "$(find_tool "$linked" bin/cosmwasm-check)"
mkdir -p "$linked/.tools/bin"
touch "$linked/.tools/bin/cosmwasm-check"
expect "a worktree's own tool comes first" "$linked/.tools/bin/cosmwasm-check" \
  "$(find_tool "$linked" bin/cosmwasm-check)"
expect "a worktree's own .tools does not hide the main checkout's other tools" \
  "$main/.tools/binaryen-132.0.0/bin/wasm-opt" "$(find_tool "$linked" binaryen-132.0.0/bin/wasm-opt)"

if [ "$failures" -gt 0 ]; then
  echo "build helpers: $failures failure(s)"
  exit 1
fi
echo "build helpers: all tests passed"
