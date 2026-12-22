#!/usr/bin/env bash
# Symlink the Claude Code commands and agents into ~/.claude.
#
#   install-commands.sh         from the launcher's copy when there is one (see install.sh), else from this clone
#   install-commands.sh --dev   from this clone, so editing them here updates them everywhere
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/app-copy.sh
. "$here/lib/app-copy.sh"

dev=false
for arg in "$@"; do
  case "$arg" in
    --dev) dev=true ;;
    *) die "unknown argument: $arg (usage: install-commands.sh [--dev])" ;;
  esac
done

repo="$(cd "$here/.." && pwd)"
app="$(app_dir)"
if [ "$dev" = true ]; then
  root="$repo"
  from="this clone (--dev)"
elif is_copy "$app"; then
  root="$app"
  from="the launcher's copy"
else
  root="$repo"
  from="this clone (there is no launcher copy)"
fi

link_commands "$root"

echo "Linked from $from: $root"
ls -l "$HOME/.claude/commands" "$HOME/.claude/agents" | grep -- "$root/claude/" || true
