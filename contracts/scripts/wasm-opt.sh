#!/usr/bin/env bash
# The one wasm-opt the contract build uses: binaryen 132.0.0 as published on
# npm, which is binaryen compiled to wasm with a node launcher. It computes the
# same output on every host, unlike native binaryen builds, whose output and
# passes vary by version and platform (Homebrew's 133 aborts in -Oz on these
# modules).
#
# On first use it installs the launcher into BINARYEN_DIR (default
# .tools/binaryen-132.0.0 in this checkout, or in the main checkout when this
# is a linked git worktree), checking the npm tarball and the launcher against
# pinned SHA-256 sums; every call checks the launcher again.
#
# Usage: contracts/scripts/wasm-opt.sh <wasm-opt arguments>
# Needs: node 20 or newer, and curl and tar for the first install.
set -euo pipefail

VERSION="132.0.0"
TARBALL_URL="https://registry.npmjs.org/binaryen/-/binaryen-$VERSION.tgz"
TARBALL_SHA256="6543555fb29bb92548f325c7dc18e9ab7dbb1215edda25993d1e3f71d85b8618"
LAUNCHER_SHA256="608c021fa3f2c68cdc26f06a1454341089a0e689abb71cbe5a23ef7300e7f3e3"

SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPTS/lib.sh"
REPO_DIR="$(cd "$SCRIPTS/../.." && pwd)"
if [ -n "${BINARYEN_DIR:-}" ]; then
  DIR="$BINARYEN_DIR"
elif LAUNCHER="$(find_tool "$REPO_DIR" "binaryen-$VERSION/bin/wasm-opt")"; then
  DIR="$(dirname "$(dirname "$LAUNCHER")")"
else
  DIR="$(shared_tools_dir "$REPO_DIR")/binaryen-$VERSION"
fi
LAUNCHER="$DIR/bin/wasm-opt"

fail() { echo "error: $*" >&2; exit 1; }
sha256_of() { sha256 < "$1" | cut -d' ' -f1; }

command -v node > /dev/null || fail "node not found; wasm-opt runs on node 20 or newer"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "node $(node --version) is too old; wasm-opt needs node 20 or newer"

if [ ! -f "$LAUNCHER" ] || [ "$(sha256_of "$LAUNCHER")" != "$LAUNCHER_SHA256" ]; then
  echo "installing binaryen $VERSION (npm) into $DIR" >&2
  staging="$(mktemp -d)"
  trap 'rm -rf "$staging"' EXIT
  curl --fail --location --silent --show-error --output "$staging/binaryen.tgz" "$TARBALL_URL"
  [ "$(sha256_of "$staging/binaryen.tgz")" = "$TARBALL_SHA256" ] \
    || fail "$TARBALL_URL does not match its pinned SHA-256"
  tar -xzf "$staging/binaryen.tgz" -C "$staging" package/LICENSE package/bin/wasm-opt package/bin/package.json
  [ "$(sha256_of "$staging/package/bin/wasm-opt")" = "$LAUNCHER_SHA256" ] \
    || fail "the wasm-opt launcher in $TARBALL_URL does not match its pinned SHA-256"
  # bin/package.json marks the launcher as CommonJS. Each file is renamed into
  # place, so a concurrent install never leaves a half-written launcher.
  mkdir -p "$DIR/bin"
  for file in LICENSE bin/package.json bin/wasm-opt; do
    cp "$staging/package/$file" "$DIR/$file.$$"
    mv -f "$DIR/$file.$$" "$DIR/$file"
  done
  rm -rf "$staging"
  trap - EXIT
fi

exec node "$LAUNCHER" "$@"
