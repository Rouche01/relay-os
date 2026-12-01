#!/usr/bin/env bash
# Pull CommunityEngager dogfood artifacts from the ThinkPad for local analysis.
#
# Usage:
#   ./deploy/export-thinkpad-ce.sh
#   CE_SSH=richard@home-thinkpad CE_SINCE="7 days ago" ./deploy/export-thinkpad-ce.sh
#
# Env overrides:
#   CE_SSH          SSH target (default: richard@home-thinkpad; same as ssh-hsv)
#   CE_REMOTE_ROOT  Deploy root on host (default: /opt/relay-os)
#   CE_OUT          Local export dir (default: <repo>/.data/thinkpad-ce-export)
#   CE_SINCE        journalctl --since (default: 14 days ago)
#   CE_SKIP_DATA=1  Skip data/ rsync (runs + journal only)
#   CE_SKIP_JOURNAL=1  Skip journal dump
#   CE_SKIP_RUNS=1  Skip runs/ rsync

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CE_SSH="${CE_SSH:-richard@home-thinkpad}"
CE_REMOTE_ROOT="${CE_REMOTE_ROOT:-/opt/relay-os}"
CE_OUT="${CE_OUT:-$ROOT/.data/thinkpad-ce-export}"
CE_SINCE="${CE_SINCE:-14 days ago}"

REMOTE_RUNS="${CE_REMOTE_ROOT}/logs/runs/"
REMOTE_DATA="${CE_REMOTE_ROOT}/data/"

# Actual units on the ThinkPad (not relay-community-*).
JOURNAL_UNITS=(
  relay-os-scheduler.service
  relay-os-admin.service
  relay-os.service
)

mkdir -p "$CE_OUT"

echo "==> export → $CE_OUT"
echo "    ssh=$CE_SSH  remote=$CE_REMOTE_ROOT  since=$CE_SINCE"

if [[ "${CE_SKIP_RUNS:-0}" != "1" ]]; then
  echo "==> rsync runs/"
  mkdir -p "$CE_OUT/runs"
  rsync -avz --progress \
    "${CE_SSH}:${REMOTE_RUNS}" \
    "$CE_OUT/runs/"
fi

if [[ "${CE_SKIP_DATA:-0}" != "1" ]]; then
  echo "==> rsync data/ (excluding cookies)"
  mkdir -p "$CE_OUT/data"
  rsync -avz --progress \
    --exclude 'cookies/' \
    "${CE_SSH}:${REMOTE_DATA}" \
    "$CE_OUT/data/"
fi

if [[ "${CE_SKIP_JOURNAL:-0}" != "1" ]]; then
  echo "==> journalctl (${JOURNAL_UNITS[*]})"
  unit_args=()
  for u in "${JOURNAL_UNITS[@]}"; do
    unit_args+=(-u "$u")
  done
  # Pass argv over SSH (no remote shell) so --since with spaces stays intact.
  ssh "$CE_SSH" journalctl "${unit_args[@]}" --since "$CE_SINCE" --no-pager \
    >"$CE_OUT/journal.txt"
  echo "    wrote $CE_OUT/journal.txt ($(wc -l <"$CE_OUT/journal.txt" | tr -d ' ') lines)"
fi

echo "==> done"
ls -lah "$CE_OUT"
