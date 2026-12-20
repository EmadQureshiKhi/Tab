# shellcheck shell=bash
# Helpers shared by the contract build scripts. Source it; it runs nothing.
# Tested by scripts/build.test.sh.

# SHA-256 in `sha256sum` format, with whichever tool the host has.
sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

# The tools dir that installs go to for the checkout at $1: in a linked git
# worktree, the main checkout's git-ignored .tools/, so every worktree shares
# one install of each tool; otherwise the checkout's own.
shared_tools_dir() {
  local repo="$1" common
  if command -v git > /dev/null \
    && common="$(git -C "$repo" rev-parse --git-common-dir 2> /dev/null)" \
    && common="$(cd "$repo" && cd "$common" && pwd)" \
    && [ "$(basename "$common")" = .git ] \
    && [ "$(dirname "$common")" != "$repo" ]; then
    echo "$(dirname "$common")/.tools"
  else
    echo "$repo/.tools"
  fi
}

# Prints where tool $2 (a path under .tools/) lives for the checkout at $1: the
# checkout's own .tools/ first, then the shared one. Fails if neither has it.
find_tool() {
  local repo="$1" tool="$2" dir
  for dir in "$repo/.tools" "$(shared_tools_dir "$repo")"; do
    if [ -e "$dir/$tool" ]; then
      echo "$dir/$tool"
      return 0
    fi
  done
  return 1
}

# The artifact name of one checksum line ("<sum>  <name>" or "<sum> *<name>").
checksum_name() {
  local name="${1#* }"
  name="${name# }"
  echo "${name#\*}"
}

# Writes fresh sums for the artifacts given after $2 into checksum file $1 and
# keeps every other line, unless $2 is "prune", which keeps only the fresh
# ones. Lines are sorted by artifact name.
update_checksums() {
  local file="$1" mode="$2" artifact line name fresh
  shift 2
  local names=()
  for artifact in "$@"; do names+=("$(basename "$artifact")"); done
  {
    for artifact in "$@"; do
      (cd "$(dirname "$artifact")" && sha256 -- "$(basename "$artifact")")
    done
    if [ "$mode" != prune ] && [ -f "$file" ]; then
      while IFS= read -r line || [ -n "$line" ]; do
        [ -n "$line" ] || continue
        name="$(checksum_name "$line")"
        for fresh in "${names[@]+"${names[@]}"}"; do
          [ "$fresh" != "$name" ] || continue 2
        done
        printf '%s\n' "$line"
      done < "$file"
    fi
  } > "$file.$$"
  LC_ALL=C sort -k2,2 "$file.$$" > "$file.sorted.$$"
  rm -f "$file.$$"
  mv -f "$file.sorted.$$" "$file"
}
