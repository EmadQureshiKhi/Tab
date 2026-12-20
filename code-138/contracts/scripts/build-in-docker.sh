#!/usr/bin/env bash
# Runs scripts/build.sh in a pinned Linux image, so anyone can reproduce the
# contract artifacts and CI can check them against deploy/checksums.txt.
#
# The image: node 20.20.2 on Debian bookworm (pinned by digest), rustup 1.29.3
# (pinned by SHA-256) with Rust 1.81.0 and the wasm32 target, cosmwasm-check
# 1.5.8 (cargo install --locked) and the wasm-opt of scripts/wasm-opt.sh.
# The repo is mounted read-only and the build runs as the calling user; the
# host's target dir and tools are never used.
#
# Usage: contracts/scripts/build-in-docker.sh [--check | --prune] [--platform linux/amd64|linux/arm64]
#   (default)   build every contract; artifacts go to contracts/artifacts/ and
#               their lines in deploy/checksums.txt are rewritten, as build.sh
#               does (ARTIFACTS_DIR and CHECKSUMS_FILE as in build.sh)
#   --prune     as the default, and drop every other line of the checksum file
#   --check     build every contract into a scratch dir and fail unless
#               deploy/checksums.txt lists exactly those artifacts with those
#               sums; writes nothing in the repo
#   --platform  the image's platform; default the Docker server's own (CI uses
#               linux/amd64, which an arm64 machine runs under emulation)
# Env:   DOCKER_CPUS (CPUs for the container, default 2), JOBS (default DOCKER_CPUS)
set -euo pipefail

SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$SCRIPTS/lib.sh"
REPO_DIR="$(cd "$SCRIPTS/../.." && pwd)"
CPUS="${DOCKER_CPUS:-2}"
JOBS="${JOBS:-$CPUS}"
ARTIFACTS="${ARTIFACTS_DIR:-$REPO_DIR/contracts/artifacts}"
CHECKSUMS="${CHECKSUMS_FILE:-$REPO_DIR/deploy/checksums.txt}"

fail() { echo "error: $*" >&2; exit 1; }

check=0
prune=keep
platform=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) check=1 ;;
    --prune) prune=prune ;;
    --platform) platform="${2:?--platform needs a value}"; shift ;;
    --platform=*) platform="${1#--platform=}" ;;
    -h | --help) sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p;}' "$0"; exit 0 ;;
    *) fail "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

[ "$check" = 0 ] || [ "$prune" = keep ] || fail "--check writes nothing, so --prune has no meaning with it"
command -v docker > /dev/null || fail "docker not found"
[ -n "$platform" ] || platform="$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"
case "$platform" in
  linux/amd64 | linux/arm64) ;;
  *) fail "unsupported platform $platform; use linux/amd64 or linux/arm64" ;;
esac

work="$(mktemp -d)"
container="tab-contracts-build-$$"
cleanup() {
  docker rm --force "$container" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The build context is this scripts dir: the image copies wasm-opt.sh and lib.sh only.
# Layers run from slowest to fastest to change, so a new wasm-opt pin does not
# compile cosmwasm-check again.
echo "==> image for $platform"
docker build --platform "$platform" --build-arg "JOBS=$JOBS" --iidfile "$work/image-id" \
  --tag "tab-contracts-build:${platform#linux/}" --file - "$SCRIPTS" <<'DOCKERFILE'
FROM node:20.20.2-bookworm-slim@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0

# gcc links the build scripts and proc macros that run on the build host; its
# version never reaches the wasm.
RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates curl gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*

ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) triple=x86_64-unknown-linux-gnu; sum=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;; \
      aarch64) triple=aarch64-unknown-linux-gnu; sum=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;; \
      *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --silent --show-error --output /tmp/rustup-init \
      "https://static.rust-lang.org/rustup/archive/1.29.3/$triple/rustup-init"; \
    echo "$sum  /tmp/rustup-init" | sha256sum --check --strict -; \
    chmod +x /tmp/rustup-init; \
    /tmp/rustup-init -y --no-modify-path --profile minimal \
      --default-toolchain 1.81.0 --target wasm32-unknown-unknown; \
    rm /tmp/rustup-init

ARG JOBS=2
RUN cargo +1.81.0 install --locked --jobs "$JOBS" --root /opt/tools cosmwasm-check --version 1.5.8 \
 && rm -rf /opt/cargo/registry

COPY lib.sh wasm-opt.sh /opt/scripts/
RUN BINARYEN_DIR=/opt/binaryen bash /opt/scripts/wasm-opt.sh --version

# The build runs as the caller's uid, so everything it writes lives under /build.
RUN mkdir --mode=1777 /build
ENV HOME=/build CARGO_HOME=/build/cargo WASM_TARGET_DIR=/build/target \
    BINARYEN_DIR=/opt/binaryen COSMWASM_CHECK=/opt/tools/bin/cosmwasm-check
DOCKERFILE

mkdir -p "$work/out"
echo "==> build.sh in $platform ($CPUS CPUs)"
docker run --rm --init --name "$container" --platform "$platform" --cpus "$CPUS" \
  --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$REPO_DIR,dst=/repo,readonly" \
  --mount "type=bind,src=$work/out,dst=/out" \
  --env "JOBS=$JOBS" --env ARTIFACTS_DIR=/out/artifacts --env CHECKSUMS_FILE=/out/checksums.txt \
  "$(cat "$work/image-id")" nice -n 10 bash /repo/contracts/scripts/build.sh

if [ "$check" = 1 ]; then
  if ! diff -u "$CHECKSUMS" "$work/out/checksums.txt"; then
    fail "the $platform build differs from ${CHECKSUMS#"$REPO_DIR"/}; contracts/README.md (Reproducible builds) explains what to do"
  fi
  echo "==> every artifact matches ${CHECKSUMS#"$REPO_DIR"/}"
else
  mkdir -p "$ARTIFACTS" "$(dirname "$CHECKSUMS")"
  built=()
  for artifact in "$work/out/artifacts/"*.wasm; do
    cp "$artifact" "$ARTIFACTS/"
    built+=("$ARTIFACTS/$(basename "$artifact")")
  done
  update_checksums "$CHECKSUMS" "$prune" "${built[@]}"
  echo "==> $CHECKSUMS"
  cat "$CHECKSUMS"
fi
