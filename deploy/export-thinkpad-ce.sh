#!/usr/bin/env bash
# Pull CommunityEngager dogfood artifacts from the ThinkPad for local analysis.
#
# Layout (under .data/thinkpad-ce-export by default):
#
#   snapshots/<UTC-stamp>/   immutable raw pull (runs/, data/, journal.txt, meta.json)
#   latest -> snapshots/<UTC-stamp>
#   analyses/<name>/         write-ups / derived metrics (never overwritten by export)
#
# Usage:
#   ./deploy/export-thinkpad-ce.sh
#   CE_SSH=richard@home-thinkpad CE_SINCE="7 days ago" ./deploy/export-thinkpad-ce.sh
#   CE_LABEL=pre-scout-tune ./deploy/export-thinkpad-ce.sh
#
# Env overrides:
#   CE_SSH          SSH target (default: richard@home-thinkpad; same as ssh-hsv)
#   CE_REMOTE_ROOT  Deploy root on host (default: /opt/relay-os)
#   CE_ROOT         Export root (default: <repo>/.data/thinkpad-ce-export)
#   CE_OUT          Alias for CE_ROOT (compat)
#   CE_SINCE        journalctl --since (default: 14 days ago)
#   CE_LABEL        Optional suffix on snapshot dir (safe chars only)
#   CE_SKIP_DATA=1  Skip data/ rsync (runs + journal only)
#   CE_SKIP_JOURNAL=1  Skip journal dump
#   CE_SKIP_RUNS=1  Skip runs/ rsync

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CE_SSH="${CE_SSH:-richard@home-thinkpad}"
CE_REMOTE_ROOT="${CE_REMOTE_ROOT:-/opt/relay-os}"
CE_ROOT="${CE_ROOT:-${CE_OUT:-$ROOT/.data/thinkpad-ce-export}}"
CE_SINCE="${CE_SINCE:-14 days ago}"
CE_LABEL="${CE_LABEL:-}"

REMOTE_RUNS="${CE_REMOTE_ROOT}/logs/runs/"
REMOTE_DATA="${CE_REMOTE_ROOT}/data/"

JOURNAL_UNITS=(
  relay-os-scheduler.service
  relay-os-admin.service
  relay-os.service
)

stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
if [[ -n "$CE_LABEL" ]]; then
  safe_label="$(printf '%s' "$CE_LABEL" | tr -cs 'A-Za-z0-9._-' '-')"
  stamp="${stamp}-${safe_label}"
fi

SNAPSHOTS_DIR="$CE_ROOT/snapshots"
ANALYSES_DIR="$CE_ROOT/analyses"
SNAP_DIR="$SNAPSHOTS_DIR/$stamp"

migrate_legacy_flat() {
  # Only when a pre-snapshot layout still sits at CE_ROOT (runs|data|journal).
  [[ -d "$CE_ROOT/runs" || -d "$CE_ROOT/data" || -f "$CE_ROOT/journal.txt" ]] || return 0

  local mig_stamp mig_dir
  mig_stamp="$(date -u +%Y-%m-%dT%H%M%SZ)-legacy"
  mig_dir="$SNAPSHOTS_DIR/$mig_stamp"
  echo "==> migrating flat export → snapshots/$mig_stamp"
  mkdir -p "$mig_dir"
  [[ -d "$CE_ROOT/runs" ]] && mv "$CE_ROOT/runs" "$mig_dir/runs"
  [[ -d "$CE_ROOT/data" ]] && mv "$CE_ROOT/data" "$mig_dir/data"
  [[ -f "$CE_ROOT/journal.txt" ]] && mv "$CE_ROOT/journal.txt" "$mig_dir/journal.txt"
  cat >"$mig_dir/meta.json" <<EOF
{
  "schemaVersion": 1,
  "kind": "thinkpad-ce-export",
  "migratedFrom": "flat",
  "exportedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "note": "Pre-snapshot layout moved here automatically"
}
EOF
  ln -sfn "snapshots/$mig_stamp" "$CE_ROOT/latest"
}

mkdir -p "$SNAPSHOTS_DIR" "$ANALYSES_DIR"
migrate_legacy_flat
mkdir -p "$SNAP_DIR"

echo "==> export → $SNAP_DIR"
echo "    ssh=$CE_SSH  remote=$CE_REMOTE_ROOT  since=$CE_SINCE"

run_count=""
journal_lines=""
remote_git=""
remote_git="$(ssh "$CE_SSH" git -C "${CE_REMOTE_ROOT}/app" rev-parse --short HEAD 2>/dev/null || true)"

if [[ "${CE_SKIP_RUNS:-0}" != "1" ]]; then
  echo "==> rsync runs/"
  mkdir -p "$SNAP_DIR/runs"
  rsync -avz --progress \
    "${CE_SSH}:${REMOTE_RUNS}" \
    "$SNAP_DIR/runs/"
  run_count="$(find "$SNAP_DIR/runs" -type f -name '*.json' | wc -l | tr -d ' ')"
fi

if [[ "${CE_SKIP_DATA:-0}" != "1" ]]; then
  echo "==> rsync data/ (excluding cookies)"
  mkdir -p "$SNAP_DIR/data"
  rsync -avz --progress \
    --exclude 'cookies/' \
    "${CE_SSH}:${REMOTE_DATA}" \
    "$SNAP_DIR/data/"
fi

if [[ "${CE_SKIP_JOURNAL:-0}" != "1" ]]; then
  echo "==> journalctl (${JOURNAL_UNITS[*]})"
  unit_args=()
  for u in "${JOURNAL_UNITS[@]}"; do
    unit_args+=(-u "$u")
  done
  ssh "$CE_SSH" journalctl "${unit_args[@]}" --since "$CE_SINCE" --no-pager \
    >"$SNAP_DIR/journal.txt"
  journal_lines="$(wc -l <"$SNAP_DIR/journal.txt" | tr -d ' ')"
  echo "    wrote journal.txt ($journal_lines lines)"
fi

export CE_SSH CE_REMOTE_ROOT CE_SINCE CE_LABEL
export CE_REMOTE_GIT="$remote_git"
export CE_RUN_COUNT="${run_count:-}"
export CE_JOURNAL_LINES="${journal_lines:-}"
export CE_SKIP_RUNS="${CE_SKIP_RUNS:-0}"
export CE_SKIP_DATA="${CE_SKIP_DATA:-0}"
export CE_SKIP_JOURNAL="${CE_SKIP_JOURNAL:-0}"

python3 - "$SNAP_DIR/meta.json" <<'PY'
import json, os, sys
from datetime import datetime, timezone

out = sys.argv[1]

def maybe_int(k: str):
    v = os.environ.get(k, "")
    return int(v) if v.isdigit() else None

meta = {
    "schemaVersion": 1,
    "kind": "thinkpad-ce-export",
    "exportedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "ssh": os.environ.get("CE_SSH", ""),
    "remoteRoot": os.environ.get("CE_REMOTE_ROOT", ""),
    "journalSince": os.environ.get("CE_SINCE", ""),
    "label": os.environ.get("CE_LABEL") or None,
    "remoteGitHead": os.environ.get("CE_REMOTE_GIT") or None,
    "journalUnits": [
        "relay-os-scheduler.service",
        "relay-os-admin.service",
        "relay-os.service",
    ],
    "artifacts": {
        "runs": os.environ.get("CE_SKIP_RUNS", "0") != "1",
        "data": os.environ.get("CE_SKIP_DATA", "0") != "1",
        "journal": os.environ.get("CE_SKIP_JOURNAL", "0") != "1",
    },
    "counts": {
        "runJsonFiles": maybe_int("CE_RUN_COUNT"),
        "journalLines": maybe_int("CE_JOURNAL_LINES"),
    },
}
with open(out, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)
    f.write("\n")
PY

ln -sfn "snapshots/$stamp" "$CE_ROOT/latest"

echo "==> latest → snapshots/$stamp"
echo "==> analyses live under $ANALYSES_DIR/<name>/ (create per review)"
echo "==> done"
ls -lah "$SNAP_DIR"
ls -lah "$CE_ROOT"
