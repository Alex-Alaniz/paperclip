#!/usr/bin/env bash
# upstream-sync-check.sh — Paperclip OSS upstream sync routine
# Compares local fork against upstream paperclipai/paperclip, flags drift,
# identifies conflicts and contribution opportunities.
#
# Usage: ./scripts/upstream-sync-check.sh [--json]
# State: .upstream-sync-state.json (tracks last-checked SHA + timestamp)
#
# Co-Authored-By: Paperclip <noreply@paperclip.ing>

set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE_FILE="$REPO_DIR/.upstream-sync-state.json"
UPSTREAM_REMOTE="origin"
UPSTREAM_BRANCH="master"
FORK_REMOTE="fork"
JSON_OUTPUT=false

[[ "${1:-}" == "--json" ]] && JSON_OUTPUT=true

cd "$REPO_DIR"

# --- Fetch latest upstream ---
git fetch "$UPSTREAM_REMOTE" --tags --quiet 2>/dev/null

# --- Load state ---
LAST_SHA=""
LAST_CHECK=""
if [[ -f "$STATE_FILE" ]]; then
  LAST_SHA=$(jq -r '.lastCheckedSha // ""' "$STATE_FILE" 2>/dev/null || echo "")
  LAST_CHECK=$(jq -r '.lastCheckedAt // ""' "$STATE_FILE" 2>/dev/null || echo "")
fi

# --- Current positions ---
UPSTREAM_HEAD=$(git rev-parse "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")
LOCAL_HEAD=$(git rev-parse HEAD)
MERGE_BASE=$(git merge-base HEAD "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" 2>/dev/null || echo "unknown")

AHEAD=$(git rev-list --count "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH"..HEAD 2>/dev/null || echo 0)
BEHIND=$(git rev-list --count HEAD.."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" 2>/dev/null || echo 0)

# --- New commits since last check ---
NEW_SINCE_LAST=0
if [[ -n "$LAST_SHA" ]]; then
  NEW_SINCE_LAST=$(git rev-list --count "$LAST_SHA".."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" 2>/dev/null || echo 0)
fi

# --- Latest release tags ---
LATEST_TAG=$(git tag -l 'v*' --sort=-version:refname | head -1)
LATEST_CANARY=$(git tag -l 'canary/*' --sort=-version:refname | head -1)

# --- Conflict detection (files that both sides touched) ---
LOCAL_FILES=$(git diff "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH"..HEAD --name-only 2>/dev/null || echo "")
UPSTREAM_FILES=""
if [[ -n "$LAST_SHA" && "$LAST_SHA" != "$UPSTREAM_HEAD" ]]; then
  UPSTREAM_FILES=$(git diff "$LAST_SHA".."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" --name-only 2>/dev/null || echo "")
elif [[ -n "$MERGE_BASE" && "$MERGE_BASE" != "unknown" ]]; then
  UPSTREAM_FILES=$(git diff "$MERGE_BASE".."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" --name-only 2>/dev/null || echo "")
fi

CONFLICTING_FILES=""
if [[ -n "$LOCAL_FILES" && -n "$UPSTREAM_FILES" ]]; then
  CONFLICTING_FILES=$(comm -12 <(echo "$LOCAL_FILES" | sort) <(echo "$UPSTREAM_FILES" | sort) 2>/dev/null || echo "")
fi
CONFLICT_COUNT=0
[[ -n "$CONFLICTING_FILES" ]] && CONFLICT_COUNT=$(echo "$CONFLICTING_FILES" | wc -l | tr -d ' ')

# --- Local-only commits (contribution candidates) ---
LOCAL_COMMITS=$(git log "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH"..HEAD --oneline 2>/dev/null || echo "")
LOCAL_COMMIT_COUNT=$(echo "$LOCAL_COMMITS" | grep -c . 2>/dev/null || echo 0)

# --- Key upstream changes (features/fixes) ---
KEY_UPSTREAM=""
if [[ -n "$LAST_SHA" ]]; then
  KEY_UPSTREAM=$(git log "$LAST_SHA".."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" --oneline --grep='feat\|fix' --regexp-ignore-case 2>/dev/null | head -20 || echo "")
else
  KEY_UPSTREAM=$(git log HEAD.."$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" --oneline --grep='feat\|fix' --regexp-ignore-case 2>/dev/null | head -20 || echo "")
fi

# --- Open PRs on upstream ---
OPEN_PRS=$(gh api repos/paperclipai/paperclip/pulls --jq '.[0:10] | .[] | "#" + (.number|tostring) + " " + .title' 2>/dev/null || echo "gh api unavailable")

# --- Save state ---
NOW=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
cat > "$STATE_FILE" << EOF
{
  "lastCheckedSha": "$UPSTREAM_HEAD",
  "lastCheckedAt": "$NOW",
  "previousSha": "$LAST_SHA",
  "previousCheckedAt": "$LAST_CHECK"
}
EOF

# --- Output ---
if $JSON_OUTPUT; then
  cat << EOJSON
{
  "checkedAt": "$NOW",
  "upstreamHead": "$UPSTREAM_HEAD",
  "localHead": "$LOCAL_HEAD",
  "mergeBase": "$MERGE_BASE",
  "ahead": $AHEAD,
  "behind": $BEHIND,
  "newSinceLastCheck": $NEW_SINCE_LAST,
  "latestRelease": "$LATEST_TAG",
  "latestCanary": "$LATEST_CANARY",
  "conflictingFileCount": $CONFLICT_COUNT,
  "localCommitCount": $LOCAL_COMMIT_COUNT,
  "previousCheck": "$LAST_CHECK"
}
EOJSON
else
  echo "============================================"
  echo "  Paperclip Upstream Sync Report"
  echo "  $(date -u +'%Y-%m-%d %H:%M UTC')"
  echo "============================================"
  echo ""
  echo "📊 DRIFT SUMMARY"
  echo "  Local ahead:  $AHEAD commits"
  echo "  Local behind: $BEHIND commits"
  echo "  Last check:   ${LAST_CHECK:-never}"
  echo "  New upstream:  $NEW_SINCE_LAST commits since last check"
  echo ""
  echo "🏷️  RELEASES"
  echo "  Latest stable: $LATEST_TAG"
  echo "  Latest canary: $LATEST_CANARY"
  echo ""
  echo "⚠️  POTENTIAL CONFLICTS ($CONFLICT_COUNT files)"
  if [[ -n "$CONFLICTING_FILES" ]]; then
    echo "$CONFLICTING_FILES" | head -20 | sed 's/^/  - /'
  else
    echo "  None detected"
  fi
  echo ""
  echo "🔀 LOCAL-ONLY COMMITS ($LOCAL_COMMIT_COUNT — contribution candidates)"
  if [[ -n "$LOCAL_COMMITS" ]]; then
    echo "$LOCAL_COMMITS" | sed 's/^/  /'
  fi
  echo ""
  echo "🆕 KEY UPSTREAM CHANGES (features/fixes)"
  if [[ -n "$KEY_UPSTREAM" ]]; then
    echo "$KEY_UPSTREAM" | sed 's/^/  /'
  else
    echo "  None since last check"
  fi
  echo ""
  echo "📋 OPEN UPSTREAM PRs"
  if [[ -n "$OPEN_PRS" ]]; then
    echo "$OPEN_PRS" | sed 's/^/  /'
  fi
  echo ""
  echo "============================================"
fi
