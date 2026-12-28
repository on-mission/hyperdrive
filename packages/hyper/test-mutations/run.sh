#!/usr/bin/env bash
# Mutation check: does a test file catch a known-bad change to Hyper?
#
# Usage, from anywhere:
#   packages/hyper/test-mutations/run.sh <patch> <test-file> [NAME=VALUE ...]
#
#   <patch>      a patch in this folder (by name) or a path to one, made
#                against the working tree, with paths from the repo root
#   <test-file>  a vitest file, relative to packages/hyper
#   NAME=VALUE   environment for the test run only
#
# Linux lane, against a file whose fixture rows run on any host, so on macOS
# these do not exit 4: field 21 is caught by the fixture rows (exit 0), and
# the state-folder write is never reached (exit 1).
#   packages/hyper/test-mutations/run.sh linux-stat-start-field-21.patch \
#     src/platform/test/linux-process.test.ts
#   packages/hyper/test-mutations/run.sh linux-start-writes-state-folder.patch \
#     src/platform/test/linux-process.test.ts
#
# The runner's own control: a comment-only patch is never caught, so this
# must exit 1. A runner that exits 0 here says "caught" for everything.
#   packages/hyper/test-mutations/run.sh control-comment-only.patch \
#     src/platform/test/linux-process.test.ts
#
# What it does: applies the patch with `git apply`, runs the test file,
# reverses the patch with `git apply -R` (always, on any exit), and checks
# every patched file's checksum matches what it was before.
#
# Exit status:
#   0  caught: at least one test failed under the mutation; tree restored
#   1  NOT caught: every test that ran passed under the mutation
#   2  usage error, the patch does not apply to this tree, or the
#      workspace's vitest is not installed (run `pnpm install`)
#   3  the tree could not be restored: patched files differ from before
#   4  nothing ran: every test was skipped (e.g. a Linux-only file on
#      macOS), or the file failed to load. The mutation was not judged.

set -u

usage() {
  sed -n '2,10p' "$0" >&2
  exit 2
}

[ "$#" -ge 2 ] || usage

here=$(cd "$(dirname "$0")" && pwd)
package=$(dirname "$here")
top=$(git -C "$package" rev-parse --show-toplevel) || exit 2

patch_arg=$1
test_file=$2
shift 2

if [ -f "$patch_arg" ]; then
  patch=$(cd "$(dirname "$patch_arg")" && pwd)/$(basename "$patch_arg")
elif [ -f "$here/$patch_arg" ]; then
  patch=$here/$patch_arg
else
  echo "run.sh: no patch $patch_arg" >&2
  exit 2
fi

if [ ! -f "$package/$test_file" ]; then
  echo "run.sh: no test file $test_file under $package" >&2
  exit 2
fi

for assignment in "$@"; do
  case $assignment in
    [A-Za-z_]*=*) ;;
    *)
      echo "run.sh: '$assignment' is not NAME=VALUE" >&2
      exit 2
      ;;
  esac
done

# The workspace's own vitest, found the way the package's `test` script finds
# it: node_modules/.bin from the package up to the repo root, no further (a
# checkout nested in another one must not borrow the outer one's vitest).
# Never npx: when the workspace's vitest is missing, npx downloads an
# unpinned one from the registry and runs that instead.
# Physical paths on both sides: git reports the top without symlinks (macOS
# /tmp is /private/tmp), and a mismatch would walk past it.
vitest=
dir=$(cd "$package" && pwd -P)
top_physical=$(cd "$top" && pwd -P)
while :; do
  if [ -x "$dir/node_modules/.bin/vitest" ]; then
    vitest=$dir/node_modules/.bin/vitest
    break
  fi
  if [ "$dir" = "$top_physical" ] || [ "$dir" = / ]; then break; fi
  dir=$(dirname "$dir")
done
if [ -z "$vitest" ]; then
  echo "run.sh: no vitest in node_modules/.bin from $package up to $top;" \
    "run \`pnpm install\` at $top first" >&2
  exit 2
fi

if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum "$@"; }
else
  checksum() { shasum -a 256 "$@"; }
fi

# The files the patch touches, from the repo root.
patched=()
while IFS=$'\t' read -r _added _removed path; do
  patched+=("$path")
done < <(git -C "$top" apply --numstat "$patch")
if [ "${#patched[@]}" -eq 0 ]; then
  echo "run.sh: $patch touches no files" >&2
  exit 2
fi

sums() { (cd "$top" && checksum "${patched[@]}"); }

if ! git -C "$top" apply --check "$patch"; then
  echo "run.sh: $patch does not apply to this tree" >&2
  exit 2
fi

before=$(sums) || exit 2
report=$(mktemp "${TMPDIR:-/tmp}/hyper-mutation-report.XXXXXX")
applied=0
outcome=1

restore() {
  if [ "$applied" = 1 ]; then
    if ! git -C "$top" apply -R "$patch"; then
      echo "run.sh: could not reverse $patch; restore by hand:" >&2
      echo "  git -C $top apply -R $patch" >&2
      return 1
    fi
    applied=0
  fi
  if [ "$(sums)" != "$before" ]; then
    echo "run.sh: patched files differ from before the run:" >&2
    sums >&2
    return 1
  fi
}

on_exit() {
  rm -f "$report"
  if ! restore; then exit 3; fi
  echo "run.sh: tree restored ($(basename "$patch") reversed, checksums match)"
  exit "$outcome"
}
trap on_exit EXIT
trap 'outcome=130; exit' INT TERM HUP

git -C "$top" apply "$patch" || exit 2
applied=1
echo "run.sh: applied $(basename "$patch"); running $test_file"

(cd "$package" && env "$@" "$vitest" run "$test_file" \
  --reporter=default --reporter=json --outputFile="$report")

# Counts from vitest's JSON report: failed tests, and tests that ran at all.
counts=$(node -e '
  const fs = require("node:fs")
  const text = fs.readFileSync(process.argv[1], "utf8")
  if (text.trim() === "") { console.log("0 0"); process.exit(0) }
  const r = JSON.parse(text)
  console.log(`${r.numFailedTests} ${r.numPassedTests + r.numFailedTests}`)
' "$report" 2>/dev/null) || counts="0 0"
failed=${counts% *}
ran=${counts#* }

if [ "$ran" = 0 ]; then
  echo "run.sh: NOT JUDGED: no test in $test_file ran (all skipped, or it failed to load)"
  outcome=4
elif [ "$failed" -gt 0 ]; then
  echo "run.sh: CAUGHT: $failed of $ran test(s) failed under $(basename "$patch")"
  outcome=0
else
  echo "run.sh: NOT CAUGHT: all $ran test(s) passed under $(basename "$patch")"
  outcome=1
fi
