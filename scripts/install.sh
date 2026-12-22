#!/usr/bin/env bash
# Make (or move) the launcher's own copy of the repo, build it, link the commands and agents from it and write the
# systemd unit that runs it (#129, ADR 0016). It never starts or restarts the service: use update.sh for that.
#
#   scripts/install.sh [<ref>]     the default ref is origin/main
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/app-copy.sh
. "$here/lib/app-copy.sh"

# Refuses a path that systemd would read as something else in a unit file.
check_unit_path() {
  local bad='[[:space:]\%$"'"'"']'
  if [[ "$1" =~ $bad ]]; then
    die "can't write this path into a systemd unit (whitespace, %, \$, a quote or a backslash): $1"
  fi
}

# The unit's PATH: the template's, with the folders of the tools a run needs put in front when they are missing.
unit_path() {
  local template="$1" path tool found dir extra=""
  path="$(sed -n 's/^Environment=PATH=//p' "$template")"
  for tool in node pnpm claude gh git; do
    if ! found="$(command -v "$tool")" || [[ "$found" != /* ]]; then
      echo "warning: $tool isn't on PATH, so the service may not find it" >&2
      continue
    fi
    dir="$(dirname "$found")"
    case ":${path//%h/$HOME}:$extra" in
      *":$dir:"*) ;;
      *)
        check_unit_path "$dir"
        extra="$extra$dir:"
        ;;
    esac
  done
  echo "$extra$path"
}

write_unit() {
  local app="$1" node="$2" template="$1/deploy/krispy-launcher.service"
  local dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  local unit="$dir/krispy-launcher.service" path line next
  path="$(unit_path "$template")"
  mkdir -p "$dir"
  next="$(mktemp "$unit.XXXXXX")"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      WorkingDirectory=*) printf 'WorkingDirectory=%s\n' "$app" ;;
      ExecStart=*) printf 'ExecStart=%s %s/dist/main.js\n' "$node" "$app" ;;
      Environment=PATH=*) printf 'Environment=PATH=%s\n' "$path" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done <"$template" >"$next"
  chmod 644 "$next"
  if [ -e "$unit" ] && ! cmp -s "$unit" "$next"; then
    cp "$unit" "$unit.bak"
    echo "The unit at $unit was different. It is saved as $unit.bak."
  fi
  # A rename replaces a symlinked unit instead of writing through it into a clone.
  mv -f "$next" "$unit"
  echo "Wrote $unit"
}

main() {
  [ "$#" -le 1 ] || die "usage: install.sh [<ref>]"
  local ref="${1:-origin/main}" app node url sha new

  app="$(app_dir)"
  node="$(command -v node)" || die "node isn't on PATH"
  command -v pnpm >/dev/null || die "pnpm isn't on PATH"
  check_unit_path "$app"
  check_unit_path "$node"

  if [ -e "$app" ]; then
    is_copy "$app" || die "$app exists and isn't a git clone; move it away"
    require_clean "$app"
  else
    url="$(git -C "$here" remote get-url origin)" || die "this clone has no origin to copy from"
    mkdir -p "$(dirname "$app")"
    # Cloned beside and renamed, so an interrupted clone never looks like the copy.
    new="$(mktemp -d "$app.clone.XXXXXX")"
    if ! git clone --quiet "$url" "$new"; then
      rm -rf -- "$new"
      die "couldn't clone $url"
    fi
    mv "$new" "$app"
  fi
  fetch_copy "$app"
  sha="$(resolve_ref "$app" "$ref")"
  move_to "$app" "$sha" || die "installing or building $sha failed"
  link_commands "$app"
  write_unit "$app" "$node"

  echo "The launcher's copy is at $app, on $sha."
  systemctl --user daemon-reload || echo "warning: run 'systemctl --user daemon-reload' yourself" >&2
  if systemctl --user is-active --quiet krispy-launcher; then
    echo "The service is running. Move it onto this copy with: $here/update.sh"
  else
    echo "Start it with: systemctl --user enable --now krispy-launcher"
  fi
}

main "$@"; exit
