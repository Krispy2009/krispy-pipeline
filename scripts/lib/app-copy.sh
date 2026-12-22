# Shared by install.sh, update.sh and install-commands.sh (#129, ADR 0016). Sourced, not run.

die() {
  echo "error: $*" >&2
  exit 1
}

# The launcher's own copy of the repo. Nothing but install.sh and update.sh changes it.
app_dir() {
  echo "${XDG_DATA_HOME:-$HOME/.local/share}/krispy-pipeline/app"
}

# The launcher's active claims. The same rule as `stateDir()` in src/sources/cursor.ts.
claims_file() {
  echo "${XDG_STATE_HOME:-$HOME/.local/state}/krispy-pipeline/active.json"
}

is_copy() {
  [ -d "$1/.git" ]
}

# Refuses a copy with local changes. A state that can't be read counts as changed.
require_clean() {
  local status
  status="$(git -C "$1" status --porcelain --untracked-files=normal)" || die "can't read the state of $1"
  [ -z "$status" ] || die "$1 has local changes, and it is never edited by hand:
$status"
}

fetch_copy() {
  git -C "$1" fetch --quiet --prune --tags --force origin || die "couldn't fetch into $1"
}

# Prints the commit of a ref. A name is the remote's branch first, so `main` never means the copy's stale local branch.
resolve_ref() {
  local dir="$1" ref="$2" sha
  case "$ref" in
    '' | -*) die "not a ref: $ref" ;;
  esac
  sha="$(git -C "$dir" rev-parse --verify --quiet "refs/remotes/origin/$ref^{commit}")" ||
    sha="$(git -C "$dir" rev-parse --verify --quiet "$ref^{commit}")" ||
    die "no such ref: $ref"
  echo "$sha"
}

# Checks the commit out, installs and builds. Chained, because a caller's `if` turns `set -e` off in here.
move_to() {
  git -C "$1" checkout --quiet --detach "$2" &&
    (cd "$1" && pnpm install --frozen-lockfile && pnpm build)
}

# Links the commands and agents under <root>/claude into ~/.claude, and drops links to ones that <root> no longer has.
link_commands() {
  local root="$1" kind link target file
  for kind in commands agents; do
    mkdir -p "$HOME/.claude/$kind"
    for link in "$HOME/.claude/$kind"/*.md; do
      [ -L "$link" ] || continue
      target="$(readlink "$link")"
      if [[ "$target" == "$root/claude/"* && ! -e "$link" ]]; then
        rm -f -- "$link"
      fi
    done
    for file in "$root/claude/$kind"/*.md; do
      [ -e "$file" ] || continue
      ln -sfn "$file" "$HOME/.claude/$kind/$(basename "$file")"
    done
  done
}
