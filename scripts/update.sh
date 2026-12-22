#!/usr/bin/env bash
# Move the launcher's own copy to a ref, rebuild it, relink the commands and restart the service once no step is
# waiting or running (#129, ADR 0016).
#
#   scripts/update.sh [<ref>] [--now] [--wait <minutes>]
#
# <ref> defaults to origin/main. --wait (default 60, 0 looks once) limits each wait for the launcher to be idle.
# --now doesn't wait.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib/app-copy.sh
. "$here/lib/app-copy.sh"

usage="usage: update.sh [<ref>] [--now] [--wait <minutes>]"

# Waits until there are no claims. Fails when that takes longer than $1 seconds. A file that can't be read ends the script.
wait_for_idle() {
  local deadline=$((SECONDS + $1)) count said=false
  while true; do
    count="$(node "$helper" "$(claims_file)")" || die "can't tell whether the launcher is idle, so it isn't restarted"
    [ "$count" != 0 ] || return 0
    [ "$SECONDS" -lt "$deadline" ] || return 1
    if [ "$said" = false ]; then
      echo "Waiting for the launcher: $count step(s) waiting or running."
      said=true
    fi
    sleep 2
  done
}

main() {
  local ref="" now=false wait=60
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --now) now=true ;;
      --wait)
        [ "$#" -ge 2 ] || die "$usage"
        wait="$2"
        shift
        ;;
      -*) die "$usage" ;;
      *)
        [ -z "$ref" ] || die "$usage"
        ref="$1"
        ;;
    esac
    shift
  done
  ref="${ref:-origin/main}"
  [[ "$wait" =~ ^[0-9]{1,5}$ ]] || die "$usage"
  local limit=$((10#$wait * 60))

  local app sha previous state running=false
  app="$(app_dir)"
  is_copy "$app" || die "there is no copy at $app; run scripts/install.sh first"
  require_clean "$app"
  command -v node >/dev/null || die "node isn't on PATH"
  command -v pnpm >/dev/null || die "pnpm isn't on PATH"
  fetch_copy "$app"
  sha="$(resolve_ref "$app" "$ref")"
  previous="$(git -C "$app" rev-parse HEAD)"

  # No answer at all means systemd couldn't be asked, which isn't the same as a stopped service.
  state="$(systemctl --user is-active krispy-launcher)" || true
  [ -n "$state" ] || die "can't ask systemd whether the launcher runs; nothing was changed"
  # "activating" is also the pause before systemd restarts a crashed launcher, which would start it mid-update.
  case "$state" in
    active | activating | reloading) running=true ;;
  esac

  # Copied aside: an older ref may not have the helper, and it is needed again after the checkout.
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  helper="$scratch/active-claims.mjs"
  cp "$here/active-claims.mjs" "$helper"

  if [ "$running" = true ] && [ "$now" = false ]; then
    wait_for_idle "$limit" || die "the launcher was still busy after $wait minute(s); nothing was changed (--now doesn't wait)"
  fi

  if ! move_to "$app" "$sha"; then
    echo "Installing or building $sha failed; putting $previous back." >&2
    move_to "$app" "$previous" || die "putting $previous back failed too; fix $app before the service restarts"
    die "the copy is back at $previous and the service was not restarted"
  fi
  link_commands "$app"
  echo "The launcher's copy is now at $sha."

  if [ "$running" = false ]; then
    echo "The service isn't running, so it wasn't started."
    return 0
  fi
  if [ "$now" = false ]; then
    wait_for_idle "$limit" ||
      die "the copy moved, but the launcher was still busy after $wait minute(s), so the service was NOT restarted; run update.sh again"
  fi
  systemctl --user restart krispy-launcher
  echo "Restarted krispy-launcher."
}

main "$@"; exit
