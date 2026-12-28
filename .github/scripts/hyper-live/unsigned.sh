#!/usr/bin/env bash
# .github/scripts/hyper-live/unsigned.sh: the `unsigned` lane of hyper-live.yml.
#
# TEST-ONLY. Nothing here ships. It holds no secret and signs in to nothing:
# every check is one a fresh runner can prove with no account. The steps and
# pass criteria come from the manual checklist these runs replaced; its item
# numbers are kept as labels (RB §n).
#
# One subcommand per workflow step, so each step has its own log, timeout and
# outcome. Each subcommand appends its checks to $EV/results.tsv as
# `RESULT<TAB>check<TAB>detail` and exits 1 if any of its checks is FAIL.
# INFO rows are measurements with no pass bar (RB records them only).
# Every command's full output and exit code goes to $EV/<name>.log.
#
# The code under test is the tree at $SUBJECT, never this script's own commit:
# `hyper` is $SUBJECT/apps/hyper-cli/dist/index.js, built by `build`.
#
# Env:
#   SUBJECT  the checked-out tree under test
#   EV       the evidence folder the workflow uploads
#   LEG      the matrix leg, for the record
#   WORK     scratch folder (data folders, the probe), outside the workspace
set -euo pipefail

: "${SUBJECT:?SUBJECT is the tree under test}"
: "${EV:?EV is the evidence folder}"
: "${LEG:?LEG is the matrix leg}"
: "${WORK:?WORK is the scratch folder}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Vendor pins. `hyper status` applies the subject's own version floor
# (version-not-supported), so a pin below a floor fails `status`, loudly.
CLAUDE_VERSION=2.1.345 # `stable` on 2026-12-15; floor >= 2.1.337 (claude/version.ts)
CODEX_VERSION=0.178.0  # `latest` on 2026-12-15; floor >= 0.174.0 (codex/version.ts)
GROK_VERSION=1.0.112   # Hyper's own pin, installedGrokVersion (grok-cli/version.ts)
# Antigravity's installer takes no version: unpinned, and its version is recorded.

PROVIDERS=(claude codex grok-cli antigravity cursor)
STATE="$WORK/state"
RESULTS="$EV/results.tsv"
mkdir -p "$EV" "$STATE" "$HOME/.local/bin"

# A person's ~/.local/bin on PATH: every vendor installer here writes or links
# into it, and Hyper's own lookup includes it (platform/index.ts knownFolders).
export PATH="$HOME/.local/bin:$PATH"
# Auto-updaters off, so no binary under test changes mid-run.
export DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=true

failed=0

# Workflow-command escaping: a message escapes %, CR and LF; a property value
# (the title) also escapes : and ,.
annotate() { local s=$1; s=${s//%/%25}; s=${s//$'\r'/%0D}; s=${s//$'\n'/%0A}; printf '%s' "$s"; }
annotate_property() { local s; s="$(annotate "$1")"; s=${s//:/%3A}; s=${s//,/%2C}; printf '%s' "$s"; }

record() { # <PASS|FAIL|INFO> <check> [detail]
  local result=$1 check=$2 detail=${3:-}
  detail=${detail//$'\t'/ }
  detail=${detail//$'\n'/ }
  printf '%s\t%s\t%s\n' "$result" "$check" "$detail" >>"$RESULTS"
  case $result in
    FAIL)
      failed=1
      echo "::error title=$(annotate_property "$LEG $check")::$(annotate "$detail")"
      ;;
    *) echo "$result $check: $detail" ;;
  esac
}

finish() { exit "$failed"; }

now_ms() { echo $(($(date +%s%N) / 1000000)); }

ev() { # <name> <command...>: run it, tee to $EV/<name>.log, return its exit code
  local name=$1 log rc
  shift
  log="$EV/$name.log"
  printf '# %s leg=%s $ %s\n' "$(date -u +%FT%TZ)" "$LEG" "$*" >"$log"
  set +e
  "$@" 2>&1 | tee -a "$log"
  rc=${PIPESTATUS[0]}
  set -e
  echo "exit=$rc" | tee -a "$log"
  return "$rc"
}

output_of() { grep -v '^exit=' "$EV/$1.log" | tail -n +2; } # a log without its header and exit line
last_line() { output_of "$1" | tail -n 1; }
# A log's output without Node's process warnings: Node 24 prints
# `(node:N) ExperimentalWarning: ...` and `(Use `node --trace-warnings ...`
# for `node:sqlite` before the program's own first line.
without_node_warnings() { output_of "$1" | grep -Ev '^\(node:[0-9]+\) [A-Za-z]*Warning: |^\(Use `node --trace-warnings ' || true; }

# ── build ─────────────────────────────────────────────────────────────────────
# RB §1.5. The same install as ci.yml (frozen lockfile, pnpm from the subject's
# packageManager via corepack), then the two packages `hyper` needs.
cmd_build() {
  local rc
  cd "$SUBJECT"
  echo "subject=$(git -C "$SUBJECT" rev-parse HEAD 2>/dev/null || echo unknown)"
  rc=0
  ev build-install pnpm install --frozen-lockfile || rc=$?
  [ "$rc" = 0 ] || { record FAIL build "pnpm install exit $rc"; finish; }
  rc=0
  ev build-hyper pnpm --filter ./packages/hyper run build || rc=$?
  [ "$rc" = 0 ] || { record FAIL build "@on-mission/hyperdrive build exit $rc"; finish; }
  rc=0
  ev build-hyper-cli pnpm --filter @on-mission/hyper-cli run build || rc=$?
  [ "$rc" = 0 ] || { record FAIL build "@on-mission/hyper-cli build exit $rc"; finish; }
  ln -sfn "$SUBJECT/apps/hyper-cli/dist/index.js" "$HOME/.local/bin/hyper"
  rc=0
  ev build-help hyper --help || rc=$?
  local first
  first="$(without_node_warnings build-help | head -n 1)"
  if [ "$rc" != 0 ]; then
    record FAIL build "hyper --help exit $rc"
  elif [[ "$first" != Usage:* ]]; then
    record FAIL build "hyper --help does not open with Usage: (first line after Node's warnings: $first)"
  else
    # shellcheck disable=SC1091 # the runner's own os-release
    record PASS build "hyper --help prints Usage:; $(uname -m); $(. /etc/os-release && echo "$PRETTY_NAME"); node $(node --version)"
  fi
  finish
}

# ── setup offers ──────────────────────────────────────────────────────────────
# RB §1.6. Run at two points: `before` any vendor tool exists, and
# `after-vendor`, when the vendor CLIs are installed but Hyper's own SDK
# installs have not run. The Claude line from `after-vendor` is what the
# contradiction check in `hyper-installs` reads.
cmd_setup_offers() {
  local when=$1 p rc line
  for p in "${PROVIDERS[@]}"; do
    rc=0
    ev "setup-$when-$p" hyper setup "$p" || rc=$?
    [ "$rc" = 0 ] || record FAIL "setup $when $p" "exit $rc"
  done
  if grep -qxF "not offered  Hyper doesn't run Grok's installer. Run the steps yourself." "$EV/setup-$when-grok-cli.log"; then
    record PASS "setup $when grok-cli" "not offered: Hyper doesn't run Grok's installer"
  else
    record FAIL "setup $when grok-cli" "expected the not-offered line; got: $(grep -E '^(not offered|command)  ' "$EV/setup-$when-grok-cli.log" | tr '\n' ' ')"
  fi
  if grep -qxF 'command  Install Cursor SDK' "$EV/setup-$when-cursor.log"; then
    record PASS "setup $when cursor" "command  Install Cursor SDK"
  else
    record FAIL "setup $when cursor" "expected 'command  Install Cursor SDK'; got: $(grep -E '^(not offered|command)  ' "$EV/setup-$when-cursor.log" | tr '\n' ' ')"
  fi
  line="$(grep -E '^(not offered|command)  ' "$EV/setup-$when-claude.log" | tr '\n' ' ')"
  printf '%s\n' "$line" >"$STATE/claude-offer-$when"
  record INFO "setup $when claude" "$line"
  finish
}

# ── vendor installs ───────────────────────────────────────────────────────────
# RB §2.1a-2.4a: each recipe exactly as Hyper's setup.ts writes it, plus the
# pin. Bounded retry, 3 attempts of 3 min: a CDN blip is not a red lane, an
# outage still is, and every retry is recorded so a flaky vendor stays visible.
install_with_retry() { # <name> <recipe>; prints the attempt count
  local name=$1 recipe=$2 attempt rc=1
  for attempt in 1 2 3; do
    rc=0
    ev "install-$name-$attempt" timeout -k 10 180 bash -o pipefail -c "$recipe" >&2 || rc=$?
    if [ "$rc" = 0 ]; then
      echo "$attempt"
      return 0
    fi
    echo "::warning title=$(annotate_property "$LEG install $name")::attempt $attempt exit $rc" >&2
    [ "$attempt" = 3 ] || sleep $((attempt * 15))
  done
  return "$rc"
}

install_one() { # <name> <executable> <pinned version or empty> <recipe>
  local name=$1 exe=$2 want=$3 recipe=$4 attempts path version rc
  rc=0
  attempts="$(install_with_retry "$name" "$recipe")" || rc=$?
  if [ "$rc" != 0 ]; then
    record FAIL "install $name" "3 attempts failed, last exit $rc: $recipe"
    return
  fi
  if ! path="$(command -v "$exe")"; then
    record FAIL "install $name" "$exe is not on PATH after the installer (PATH=$PATH)"
    return
  fi
  rc=0
  version="$(timeout 15 "$exe" --version 2>&1 | head -n 1)" || rc=$?
  printf '%s\n' "$version" >"$STATE/version-$name"
  if [ "$rc" != 0 ]; then
    record FAIL "install $name" "$exe --version exit $rc: $version"
  elif [ -n "$want" ] && [[ $version != *"$want"* ]]; then
    record FAIL "install $name" "pinned $want, but $exe --version says: $version"
  else
    record PASS "install $name" "$path  $version  attempts=$attempts"
  fi
  if [ "$attempts" != 1 ]; then record INFO "install $name retries" "succeeded on attempt $attempts"; fi
}

cmd_vendor_installs() {
  install_one claude claude "$CLAUDE_VERSION" \
    "curl -fsSL https://claude.ai/install.sh | bash -s $CLAUDE_VERSION"
  # CODEX_RELEASE is the installer's own pin (install.sh: RELEASE=\${CODEX_RELEASE:-latest}).
  install_one codex codex "$CODEX_VERSION" \
    "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 CODEX_RELEASE=$CODEX_VERSION sh"
  install_one grok grok "$GROK_VERSION" \
    "curl -fsSL https://x.ai/cli/install.sh | bash -s $GROK_VERSION"
  install_one antigravity agy '' \
    'curl -fsSL https://antigravity.google/cli/install.sh | bash'
  finish
}

# ── Hyper's own installs ──────────────────────────────────────────────────────
# RB §2.1b (the P1 gate) and §2.5b. No fallback: a red here is a FAIL of P1.
cmd_hyper_installs() {
  local rc last offer
  rc=0
  ev hyper-install-claude hyper install claude --yes || rc=$?
  last="$(last_line hyper-install-claude)"
  if grep -qF 'An unavailable installer started.' "$EV/hyper-install-claude.log"; then
    record FAIL "hyper install claude" "P1: 'An unavailable installer started.' (exit $rc)"
  elif [ "$rc" != 0 ] || ! [[ $last =~ ^installed\ \ (ready|not-signed-in)$ ]]; then
    record FAIL "hyper install claude" "P1: exit $rc, last line: $last"
  else
    record PASS "hyper install claude" "$last"
    offer="$(cat "$STATE/claude-offer-after-vendor" 2>/dev/null || true)"
    # RB §1.6: a `not offered` setup line next to a working install is a
    # contradiction to report.
    if [[ $offer == "not offered  "* ]]; then
      record FAIL "claude offer vs install" "setup says '$offer' but 'hyper install claude --yes' installed"
    else
      record PASS "claude offer vs install" "setup: $offer"
    fi
  fi

  rc=0
  ev hyper-install-cursor hyper install cursor --yes || rc=$?
  last="$(last_line hyper-install-cursor)"
  if [ "$rc" = 0 ] && grep -qxF 'command  Install Cursor SDK' "$EV/hyper-install-cursor.log" &&
    [ "$last" = 'installed  not-signed-in' ]; then
    record PASS "hyper install cursor" "$last"
  else
    record FAIL "hyper install cursor" "P1: exit $rc, last line: $last"
  fi
  finish
}

# ── not signed in, all five ───────────────────────────────────────────────────
# RB §2(d) with no sign-in: every provider is found, at a supported version,
# and reports not-signed-in. Anything else (not-installed, version-not-
# supported, ready, a failure) is red.
cmd_status_all() {
  local p rc line got
  for p in "${PROVIDERS[@]}"; do
    rc=0
    ev "status-$p" timeout -k 5 60 hyper status --provider "$p" --json || rc=$?
    line="$(grep -m 1 '^{' "$EV/status-$p.log" || true)"
    # shellcheck disable=SC2016 # a JavaScript template literal, not shell
    got="$(node -e 'try { const s = JSON.parse(process.argv[1]); process.stdout.write(`${s.provider} ${s.status} ${s.version ?? "-"}`) } catch { process.stdout.write("unparsed") }' "$line")"
    if [ "$rc" = 0 ] && [[ $got == "$p not-signed-in "* ]]; then
      record PASS "status $p" "$got"
    else
      record FAIL "status $p" "exit $rc, expected '$p not-signed-in', got: $got"
    fi
  done
  finish
}

# ── the data-folder claim refuses a second holder ─────────────────────────────
# RB §5.2.
SERVE_PID=''
stop_serve() { [ -z "$SERVE_PID" ] || kill -KILL "$SERVE_PID" 2>/dev/null || true; }

cmd_claim() {
  local log="$EV/claim-serve.log" rc
  trap stop_serve EXIT
  hyper serve >"$log" 2>&1 &
  SERVE_PID=$!
  for _ in $(seq 60); do
    grep -q '^Listening on 127.0.0.1:' "$log" && break
    kill -0 "$SERVE_PID" 2>/dev/null || break
    sleep 0.5
  done
  cat "$log"
  if ! grep -q '^Listening on 127.0.0.1:' "$log"; then
    record FAIL "claim" "the first hyper serve did not print Listening on within 30 s"
    finish
  fi
  rc=0
  ev claim-second timeout -k 5 30 hyper serve || rc=$?
  if [ "$rc" = 1 ] && grep -q '^A session manager is already running for this data folder' "$EV/claim-second.log"; then
    record PASS "claim second serve" "refused, exit 1"
  else
    record FAIL "claim second serve" "expected the refusal and exit 1; exit $rc: $(output_of claim-second | tr '\n' ' ')"
  fi
  rc=0
  ev claim-sessions timeout -k 5 30 hyper sessions || rc=$?
  if [ "$rc" = 0 ]; then
    record PASS "claim first holder serves" "hyper sessions exit 0"
  else
    record FAIL "claim first holder serves" "hyper sessions exit $rc"
  fi
  kill -TERM "$SERVE_PID"
  for _ in $(seq 60); do
    kill -0 "$SERVE_PID" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$SERVE_PID" 2>/dev/null; then
    record FAIL "claim serve stops" "hyper serve still running 30 s after SIGTERM"
  else
    rc=0
    wait "$SERVE_PID" || rc=$?
    if [ "$rc" = 0 ]; then
      record PASS "claim serve stops" "exit 0 on SIGTERM"
    else
      record FAIL "claim serve stops" "exit $rc on SIGTERM"
    fi
  fi
  SERVE_PID=''
  finish
}

# ── item 10b: Cursor sign-in with no browser opener ───────────────────────────
# RB §4 10b. Linux has no opener (apps/hyper-cli browser.ts), so the link is
# printed, the opener failure is said, and the poll keeps waiting until SIGINT.
# --preserve-status: `timeout` itself would exit 124; the bar is Hyper's code.
cmd_item10b() {
  local home="$HOME/.tails-proof/homes/cursor" log="$EV/item10b-login.log" rc
  mkdir -p "$home"
  rc=0
  ev item10b-login timeout --preserve-status -k 10 -s INT 20 hyper login cursor --home "$home" || rc=$?
  local missing=()
  grep -q '^https://' "$log" || missing+=('an https:// link')
  # The sentence, optionally followed by the reason in parentheses, as in
  # `... signing in. (platform-not-supported: Not supported on this platform yet.)`.
  grep -qE "^Couldn't open a browser\. Open the link above by hand to finish signing in\.( \(.+\))?$" "$log" || missing+=("the opener line")
  grep -qxF 'The sign-in was cancelled.' "$log" || missing+=('the cancelled line')
  [ "$rc" = 0 ] || missing+=("exit 0 (got $rc)")
  if [ "${#missing[@]}" = 0 ]; then
    record PASS "item10b" "link printed, no opener said, cancelled on SIGINT, exit 0"
  else
    record FAIL "item10b" "missing: ${missing[*]}"
  fi
  finish
}

# ── leftovers ─────────────────────────────────────────────────────────────────
# RB §2(e): nothing Hyper started outlives it. Patterns are the vendor argv
# (RB §1.6 src) plus the native Claude binary's version-named path.
LEFTOVER_PATTERN='(^|[ /])(claude|codex|grok|agy)( |$)|\.local/share/claude/versions/|worker\.mjs|host-tool relay|hyper-cli/dist'

cmd_leftovers() {
  local mode=$1 out
  out="$(pgrep -af -- "$LEFTOVER_PATTERN" || true)"
  printf '%s\n' "${out:-none}" >"$EV/leftovers-$mode.log"
  if [ -z "$out" ]; then
    record PASS "leftovers $mode" "none"
  elif [ "$mode" = after-hyper ]; then
    record FAIL "leftovers $mode" "$out"
  else
    # After item 9's raw runs, which start agy directly: not Hyper's to clean.
    record INFO "leftovers $mode" "$out"
  fi
  finish
}

# ── item 9, raw half ──────────────────────────────────────────────────────────
# RB §3. Three environment states built by hand; `agy` is run directly, with
# no Hyper in between, so this measures the vendor, and every number is INFO
# (RB records the raw half only). Hyper's own status is timed under the same
# state as a recorded comparison; its pass bar (ready, completed) needs a
# signed-in Antigravity and is the signed lane's.
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"hyper-live","version":"1.0"}}}'

acp_raw() { # <env args...>: time agy acp's first reply to initialize, 30 s cap
  local t0
  t0="$(now_ms)"
  { printf '%s\n' "$INIT"; sleep 30; } | timeout -k 5 30 env "$@" agy acp | {
    IFS= read -r line || line='<no reply>'
    echo "first_reply_ms=$(($(now_ms) - t0)) reply=${line:0:160}"
  }
}

i9() { # <scenario> <env args...>
  local s=$1 t0 rc data
  shift
  t0="$(now_ms)"
  rc=0
  ev "i9-$s-raw-version" timeout -k 5 15 env "$@" agy --version || rc=$?
  record INFO "item9 $s raw agy --version" "exit=$rc elapsed_ms=$(($(now_ms) - t0))$([ "$rc" = 124 ] && echo ' STALLED')"
  printf '%s\n' "$rc" >"$STATE/i9-$s-version-rc"
  ev "i9-$s-raw-acp" acp_raw "$@" || true
  record INFO "item9 $s raw agy acp" "$(grep -m 1 '^first_reply_ms=' "$EV/i9-$s-raw-acp.log" || echo 'no measurement')"
  data="$WORK/i9-$s-data"
  mkdir -p "$data"
  t0="$(now_ms)"
  rc=0
  ev "i9-$s-hyper-status" timeout -k 5 60 env "$@" hyper status --provider antigravity --data "$data" --json || rc=$?
  record INFO "item9 $s hyper status" "exit=$rc elapsed_ms=$(($(now_ms) - t0)) $(grep -m 1 -o '"status":"[a-z-]*"' "$EV/i9-$s-hyper-status.log" || echo 'no status')"
}

cmd_item9_raw() {
  local live="$WORK/i9-live-runtime" stalled=0
  if ! command -v agy >/dev/null; then
    record FAIL "item9" "agy is not installed; the raw half cannot run"
    finish
  fi
  if [ -e /tmp/h3-dead ] || [ -e /tmp/h3-dead-runtime ]; then
    record FAIL "item9" "/tmp/h3-dead or /tmp/h3-dead-runtime exists; the dead paths must be missing"
    finish
  fi
  rm -rf "$live"
  mkdir -m 0700 "$live"
  # A: dead bus and dead runtime folder.
  i9 A -u SSH_CONNECTION DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/h3-dead/bus XDG_RUNTIME_DIR=/tmp/h3-dead-runtime
  # B: both unset.
  i9 B -u SSH_CONNECTION -u DBUS_SESSION_BUS_ADDRESS -u XDG_RUNTIME_DIR
  # C: an SSH login with a dead bus and a live runtime folder.
  i9 C 'SSH_CONNECTION=10.0.0.1 1 10.0.0.2 22' DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/h3-dead/bus "XDG_RUNTIME_DIR=$live"
  for s in A C; do [ "$(cat "$STATE/i9-$s-version-rc")" != 124 ] || stalled=1; done
  if [ "$stalled" = 0 ]; then
    record INFO "item9 stall" "not reproduced on $(cat "$STATE/version-antigravity" 2>/dev/null || echo 'unknown agy')"
  else
    record INFO "item9 stall" "reproduced on $(cat "$STATE/version-antigravity" 2>/dev/null || echo 'unknown agy')"
  fi
  finish
}

# ── the host-tool probe, type-checked against the tree under test ─────────────
# The probe stays test-only: it is copied into a scratch folder whose
# node_modules links to the subject's @on-mission/hyperdrive (built dist), its zod and
# the root @types/node, then checked with the subject's own tsc and strict
# tsconfig.base.json. Running it with no arguments proves the same imports
# resolve at run time; the round trip itself needs a sign-in (signed lane).
cmd_probe_typecheck() {
  local probe="$WORK/probe" rc
  rm -rf "$probe"
  mkdir -p "$probe/node_modules/@on-mission" "$probe/node_modules/@types"
  ln -s "$SUBJECT/packages/hyper" "$probe/node_modules/@on-mission/hyperdrive"
  ln -s "$SUBJECT/packages/hyper/node_modules/zod" "$probe/node_modules/zod"
  ln -s "$SUBJECT/node_modules/@types/node" "$probe/node_modules/@types/node"
  cp "$HERE/host-tool-probe.mts" "$probe/"
  cat >"$probe/tsconfig.json" <<EOF
{
  "extends": "$SUBJECT/tsconfig.base.json",
  "compilerOptions": { "noEmit": true, "types": ["node"], "declaration": false, "sourceMap": false },
  "files": ["host-tool-probe.mts"]
}
EOF
  rc=0
  ev probe-tsc "$SUBJECT/node_modules/.bin/tsc" -p "$probe/tsconfig.json" || rc=$?
  if [ "$rc" = 0 ]; then
    record PASS "probe type-check" "tsc --noEmit against the subject's built @on-mission/hyperdrive"
  else
    record FAIL "probe type-check" "tsc exit $rc: the probe no longer matches the subject's API"
  fi
  rc=0
  ev probe-load node "$probe/host-tool-probe.mts" || rc=$?
  if [ "$rc" = 2 ] && grep -q '^Usage: node host-tool-probe.mts' "$EV/probe-load.log"; then
    record PASS "probe imports load" "exit 2 with usage, after the imports resolved"
  else
    record FAIL "probe imports load" "expected exit 2 and the usage line; exit $rc"
  fi
  finish
}

# ── summary ───────────────────────────────────────────────────────────────────
cmd_summary() {
  local result check detail
  echo "### hyper-live unsigned: $LEG"
  echo
  echo "Subject \`${SUBJECT_REF:-?}\` at \`${SUBJECT_SHA:-?}\`; harness \`${HARNESS_SHA:-?}\`."
  echo
  if [ ! -s "$RESULTS" ]; then
    echo "No results were recorded."
    return 0
  fi
  echo '| Result | Check | Detail |'
  echo '|---|---|---|'
  while IFS=$'\t' read -r result check detail; do
    detail=${detail//|/\\|}
    echo "| $result | $check | ${detail:0:300} |"
  done <"$RESULTS"
}

case "${1:-}" in
  build) cmd_build ;;
  setup-offers) cmd_setup_offers "${2:?before or after-vendor}" ;;
  vendor-installs) cmd_vendor_installs ;;
  hyper-installs) cmd_hyper_installs ;;
  status-all) cmd_status_all ;;
  claim) cmd_claim ;;
  item10b) cmd_item10b ;;
  leftovers) cmd_leftovers "${2:?after-hyper or after-item9}" ;;
  item9-raw) cmd_item9_raw ;;
  probe-typecheck) cmd_probe_typecheck ;;
  summary) cmd_summary ;;
  *)
    echo "usage: $0 build|setup-offers <when>|vendor-installs|hyper-installs|status-all|claim|item10b|leftovers <mode>|item9-raw|probe-typecheck|summary" >&2
    exit 2
    ;;
esac
