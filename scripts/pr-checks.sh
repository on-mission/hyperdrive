#!/usr/bin/env bash
#
# pr-checks.sh: run on this machine what this repository's GitHub CI runs, so a
# change is known to pass before any CI runner starts.
#
# Usage (repo root):
#   scripts/pr-checks.sh           run everything, print PASSED or FAILED
#   scripts/pr-checks.sh --post    the same, then post the attestation comment
#                                  on the pull request whose head is HEAD, and
#                                  re-run CI runs that stopped at the gate
#
# What it runs: pnpm install --frozen-lockfile, then pnpm run check (lint,
# type-check, test, build) without turbo's cache, as CI's `checks` job does;
# then the Keeper's cargo test, if cargo is on PATH. CI's hyper-linux job adds
# Hyper's Linux-only tests and mutation runs, which only judge on Linux; they
# stay in CI.
#
# KEEP IN SYNC WITH CI: a check added to ci.yml belongs here too, unless it can
# only run on Linux.
#
# It ends with PASSED or FAILED. Only PASSED is posted. The comment's first
# line is "## PR checks — passed at <full sha>": the `gate` job in ci.yml,
# candidate.yml and codeql.yml looks for exactly that line, posted by a login
# in the repository variable CI_APPROVERS. See CONTRIBUTING.md.
#
# --post finds the pull request from GitHub; PR=<number> picks it instead.
# GH_REPO=<owner/name> picks the repository, as for any gh command.
#
# Heavy runs on a shared machine: set THROTTLE to a throttle command, and the
# whole run holds its exclusive `pr-checks` lock, one heavy step at a time.
# Off CI it also runs at lower priority (nice 10, and utility QoS on macOS)
# with two Vitest workers per package; PR_CHECKS_FULL_SPEED=1 runs it at full
# speed.

set -euo pipefail
umask 022

POST=false
if [[ "${1:-}" == "--post" ]]; then
  POST=true
  shift
fi
if [[ "$#" -ne 0 ]]; then
  echo "Usage: $0 [--post]" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# On a developer machine (not CI), leave room for whatever else runs there:
# lower priority for the whole run, and two Vitest workers per package.
# PR_CHECKS_FULL_SPEED=1 skips both.
local_run=true
case "${CI:-}" in ''|false|0) ;; *) local_run=false ;; esac
[[ -n "${GITHUB_ACTIONS:-}" ]] && local_run=false
if [[ "$local_run" == true && "${PR_CHECKS_FULL_SPEED:-}" != 1 ]]; then
  export VITEST_MAX_FORKS="${VITEST_MAX_FORKS:-2}" VITEST_MAX_THREADS="${VITEST_MAX_THREADS:-2}"
  if [[ -z "${PR_CHECKS_NICED:-}" ]]; then
    export PR_CHECKS_NICED=1
    args=()
    if [[ "$POST" == true ]]; then args=(--post); fi
    lower=(nice -n 10)
    if [[ "$(uname -s)" == Darwin ]] && command -v taskpolicy >/dev/null 2>&1; then lower+=(taskpolicy -c utility); fi
    exec "${lower[@]}" bash "$ROOT/scripts/pr-checks.sh" ${args[@]+"${args[@]}"}
  fi
  echo "pr-checks: nice $(ps -o nice= -p $$ | tr -d " "), VITEST_MAX_FORKS=$VITEST_MAX_FORKS, VITEST_MAX_THREADS=$VITEST_MAX_THREADS"
fi

if [[ -n "${THROTTLE:-}" && -z "${PR_CHECKS_LOCKED:-}" ]]; then
  export PR_CHECKS_LOCKED=1
  args=()
  if [[ "$POST" == true ]]; then args=(--post); fi
  exec "$THROTTLE" --exclusive pr-checks bash "$ROOT/scripts/pr-checks.sh" ${args[@]+"${args[@]}"}
fi

LOGS="$(mktemp -d "${TMPDIR:-/tmp}/hyperdrive-pr-checks.XXXXXX")"
FAILED=""
RAN="pnpm run check"
NOTES="on $(uname -s); Linux-only tests and mutation runs are CI's hyper-linux job"
failed() { FAILED="${FAILED:+$FAILED; }$*"; }
step() { printf '\n── %s\n' "$*"; }

HEAD_SHA="$(git rev-parse HEAD)"
DIRTY="$(git status --porcelain)"

post_refuse() { echo "✖ refusing to post: $*" >&2; exit 1; }
if [[ "$POST" == true ]]; then
  [[ -z "$DIRTY" ]] || post_refuse "the working tree is not clean, so the run would not test ${HEAD_SHA}"
  command -v gh >/dev/null 2>&1 || post_refuse "gh is not installed"
  REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)" ||
    post_refuse "gh found no GitHub repository here (set GH_REPO=<owner/name>)"
  gh api "repos/$REPO/commits/$HEAD_SHA" --silent 2>/dev/null ||
    post_refuse "${HEAD_SHA} is not on GitHub yet (push it first)"
  if [[ -n "${PR:-}" ]]; then
    PR_NUMBER="$PR"
  else
    PR_NUMBER="$(gh api "repos/$REPO/commits/$HEAD_SHA/pulls" --jq '.[0].number // empty')"
  fi
  [[ -n "$PR_NUMBER" ]] || post_refuse "no pull request on $REPO has ${HEAD_SHA} (set PR=<number>)"
  [[ "$PR_NUMBER" =~ ^[0-9]+$ ]] || post_refuse "PR=${PR_NUMBER} is not a pull request number"
  PR_STATE="$(gh api "repos/$REPO/pulls/$PR_NUMBER" --jq '"\(.state) \(.head.sha)"')"
  PR_HEAD="${PR_STATE#* }"
  [[ "${PR_STATE%% *}" == open ]] || post_refuse "$REPO#$PR_NUMBER is not open"
  [[ "$PR_HEAD" == "$HEAD_SHA" ]] ||
    post_refuse "the head of $REPO#$PR_NUMBER is ${PR_HEAD}, not ${HEAD_SHA}, so CI's gate would not accept the comment"
fi

step "checks: pnpm install --frozen-lockfile && pnpm run check"
# TURBO_FORCE: CI starts with no cache, so nothing may be replayed here either.
if pnpm install --frozen-lockfile > "$LOGS/install.log" 2>&1 &&
  TURBO_FORCE=true pnpm run check > "$LOGS/check.log" 2>&1; then
  echo "✔ checks passed"
else
  tail -40 "$LOGS/install.log" "$LOGS/check.log" 2>/dev/null || true
  failed "checks (logs: $LOGS)"
fi

step "keeper: cargo test --locked --manifest-path keeper/Cargo.toml"
if command -v cargo >/dev/null 2>&1; then
  if cargo test --locked --manifest-path keeper/Cargo.toml > "$LOGS/cargo.log" 2>&1; then
    echo "✔ keeper tests passed"
    RAN="$RAN and the Keeper's cargo test"
  else
    tail -40 "$LOGS/cargo.log" || true
    failed "keeper (log: $LOGS/cargo.log)"
  fi
else
  echo "– cargo is not on PATH: the Keeper's tests did not run"
  NOTES="$NOTES; cargo was not on PATH, so the Keeper's cargo test did not run"
fi

echo
if [[ -n "$FAILED" ]]; then
  echo "✖ PR checks FAILED at ${HEAD_SHA}: $FAILED"
  exit 1
fi
[[ -z "$DIRTY" ]] || NOTES="$NOTES; the working tree had uncommitted changes"
echo "✔ PR checks PASSED at ${HEAD_SHA} ($RAN passed; $NOTES)"

if [[ "$POST" == true ]]; then
  [[ "$(git rev-parse HEAD)" == "$HEAD_SHA" && -z "$(git status --porcelain)" ]] ||
    post_refuse "HEAD or the tree changed while the checks ran"
  body="## PR checks — passed at ${HEAD_SHA}

\`scripts/pr-checks.sh\`: $RAN passed, ${NOTES}."
  gh api "repos/$REPO/issues/$PR_NUMBER/comments" -f body="$body" > /dev/null
  echo "✔ posted on $REPO#$PR_NUMBER"
  # Runs that started before this comment existed stopped at the gate.
  # Re-running their failed jobs lets the jobs that need the gate run too.
  for workflow in ci.yml candidate.yml codeql.yml; do
    if ! ids="$(gh run list --repo "$REPO" --commit "$HEAD_SHA" --workflow "$workflow" \
      --json databaseId,conclusion -q '.[] | select(.conclusion == "failure") | .databaseId')"; then
      echo "– could not list $workflow runs at $HEAD_SHA; re-run any stopped at the gate by hand"
      continue
    fi
    for id in $ids; do
      gh run rerun "$id" --repo "$REPO" --failed > /dev/null
      echo "✔ re-ran $workflow run $id"
    done
  done
fi
