#!/usr/bin/env bash
# Regenerates the JSON schemas of every contract interface into
# contracts/schema/<interface>/, one interface per bin in tools/schema/src/bin/.
#
# Upstream documentation (cosmwasm-std's own text for Binary, Uint128, Addr and
# the like) is replaced with our own neutral descriptions before anything is
# written, and any description that still looks upstream fails the run (see
# tools/schema/src/lib.rs). The output is deterministic.
#
# Usage: contracts/scripts/schema.sh            regenerate the tracked files
#        contracts/scripts/schema.sh --check    fail if they are out of date (CI)
set -euo pipefail

CONTRACTS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SCHEMA_DIR="$CONTRACTS_DIR/schema"
TOOLCHAIN="1.81.0"
JOBS="${JOBS:-4}"

mode="write"
case "${1:-}" in
  "") ;;
  --check) mode="check" ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

cd "$CONTRACTS_DIR"
cargo "+$TOOLCHAIN" build -q --locked -j "$JOBS" -p tab-schema --bins
for bin in tools/schema/src/bin/*.rs; do
  name="$(basename "$bin" .rs)"
  cargo "+$TOOLCHAIN" run -q --locked -j "$JOBS" -p tab-schema --bin "$name" -- "$scratch/$name"
done

if [ "$mode" = "check" ]; then
  if ! diff -r "$SCHEMA_DIR" "$scratch" > "$scratch.diff" 2>&1; then
    head -40 "$scratch.diff" >&2
    rm -f "$scratch.diff"
    echo "error: contracts/schema is out of date; run contracts/scripts/schema.sh" >&2
    exit 1
  fi
  rm -f "$scratch.diff"
  echo "contracts/schema is up to date"
else
  rm -rf "$SCHEMA_DIR"
  mkdir -p "$SCHEMA_DIR"
  cp -R "$scratch"/. "$SCHEMA_DIR"/
  echo "wrote $(find "$SCHEMA_DIR" -name '*.json' | wc -l | tr -d ' ') schema files to $SCHEMA_DIR"
fi
