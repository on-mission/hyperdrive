# Offline release takeover check

Run from the workspace root with two explicit checkout paths.

```sh
node packages/hyper/src/standard/cross-build/offline.mjs /path/to/old /path/to/new
```

Each checkout needs its Hyper build in `packages/hyper/dist`, package
dependencies, and `keeper/target/debug/hyper-keeper`. Providers run in
parallel with real Keepers, real folds and stand-in agents. Each covered case
runs once after detach and once after host SIGKILL.

| Case | Antigravity | Claude | Codex | Cursor | Grok |
| --- | --- | --- | --- | --- | --- |
| Approval open under A, answered once under B | Yes | Yes | Yes | Yes | Yes |
| Tool entered under A, honest failure reply and no second execution under B | Yes | Yes | Yes | Yes | Yes |
| Retry a written steer before acceptance was heard | — | Yes | Yes | Yes | Yes |
| Harness-started work in progress | — | Background wake | — | — | Helper wake |
| Roll back to A with the same agent | Yes | Yes | Yes | Yes | Yes |
| Three host processes with the same agent | A → B → A | A → B → A | A → B → A | A → B → A | A → B → A |

Antigravity folds a recorded steer write as accepted. Its protocol has no
separate acceptance frame to delay for this case. The wake cases use
Claude's `own-turn.json` and Grok's `helper-one.jsonl` recordings. The other
stand-ins have no independently started work fixture.

Each receiving host compares the saved prefix and the new subscriber
entries against `read()` for content, order and IDs. The comparison covers
durable entries. The manager also emits `session.state` for the current
view on open. The check verifies matching turn starts and ends, the next
prompt, a fresh host tool call under the receiving host, and shutdown.
Failures name the provider, case and host and exit nonzero.

For Codex, the check also cuts the first turn in both directions and counts exactly one initialize. The changed-list rollback can be checked against the actual two folds with `node packages/hyper/src/standard/cross-build/codex-tool-rollback.mjs OLD_BUILD NEW_BUILD`. Grok's is `node packages/hyper/src/standard/cross-build/grok-tool-rollback.mjs OLD_BUILD NEW_BUILD`.

When the newer build writes a higher session store version, the older build
refuses those stores by design, and rolling back is from the pre-update
backup. The check then backs up every session store before the newer host
first opens the folder, and the requests case's return to the older build
restores that backup and has the older build open it and end the agents. The
reverse first-turn runs (newer build first) have no pre-update state, and
report themselves not run.
