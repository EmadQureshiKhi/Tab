#!/usr/bin/env bash
# RUSTC_WRAPPER for scripts/build.sh: gives every crate compiled for wasm32 a
# `-C metadata` value that does not depend on the machine that builds it.
#
# Why: cargo derives each crate's `-C metadata` from its own identity and from
# the metadata of its dependencies. Build scripts and proc macros are compiled
# for the build host, so the host triple enters their metadata and from there
# every wasm32 crate that uses a derive or has a build script (serde,
# cosmwasm-std, our own crates). rustc turns `-C metadata` into the crate's
# StableCrateId, which feeds symbol hashes, item order and TypeId values, so the
# same source gave different wasm on macOS arm64, Linux arm64 and Linux x86_64.
#
# What: on a wasm32 compile only, the value becomes a hash of what identifies a
# crate within this build (package name and version, crate name and types,
# enabled cfgs), none of which depends on the host. Every other invocation, and
# every other argument, passes through untouched.
set -euo pipefail

rustc="$1"
shift

wasm32=0
metadata_at=-1
crate_name=""
crate_types=()
cfgs=()
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg="${args[$i]}"
  next="${args[$((i + 1))]:-}"
  case "$arg" in
    --target) [ "$next" = wasm32-unknown-unknown ] && wasm32=1 ;;
    --target=wasm32-unknown-unknown) wasm32=1 ;;
    --crate-name) crate_name="$next" ;;
    --crate-type) crate_types+=("$next") ;;
    --cfg) cfgs+=("$next") ;;
    -C) case "$next" in metadata=*) metadata_at=$((i + 1)) ;; esac ;;
    -Cmetadata=*) metadata_at=$i ;;
  esac
done

if [ "$wasm32" = 1 ] && [ "$metadata_at" -ge 0 ]; then
  sorted() { [ "$#" -eq 0 ] || printf '%s\n' "$@" | LC_ALL=C sort; }
  key="$(
    printf 'tab-wasm32-metadata-v1\n'
    printf 'package %s %s\n' "${CARGO_PKG_NAME:?cargo sets CARGO_PKG_NAME}" "${CARGO_PKG_VERSION:?cargo sets CARGO_PKG_VERSION}"
    printf 'crate %s\n' "$crate_name"
    sorted "${crate_types[@]+"${crate_types[@]}"}" | sed 's/^/type /'
    sorted "${cfgs[@]+"${cfgs[@]}"}" | sed 's/^/cfg /'
  )"
  if command -v sha256sum > /dev/null; then
    digest="$(printf '%s' "$key" | sha256sum)"
  else
    digest="$(printf '%s' "$key" | shasum -a 256)"
  fi
  value="metadata=${digest:0:16}"
  if [ "${args[$metadata_at]}" = "${args[$metadata_at]#-C}" ]; then
    args[metadata_at]="$value"
  else
    args[metadata_at]="-C$value"
  fi
fi

exec "$rustc" "${args[@]+"${args[@]}"}"
