# Claude Keeper live tests

The live tests use the real signed-in Claude CLI and make billable calls. They
are skipped unless `HYPER_CLAUDE_LIVE=1`. They select `claude-haiku-5-5` and
use tiny prompts. The approval test excludes settings sources for that test
only, so a user's own permission hooks cannot answer the pending request.
Normal provider sessions leave `settingSources` unspecified.

The following builds a worker into a scratch directory without changing the
repository. Run from `packages/hyper` in an installed checkout, with an
already-built `keeper/target/debug/hyper-keeper` and a signed-in Claude CLI:

```sh
export HYPER_DIR="$PWD"
export CLAUDE_KEEPER_TMP="$(mktemp -d /tmp/hyper-claude-keeper.XXXXXX)"
export HYPER_CLAUDE_EXECUTABLE="$(command -v claude)"
export HYPER_CLAUDE_WORKER_PATH="$CLAUDE_KEEPER_TMP/build/providers/claude/worker-main.js"
export HYPER_CLAUDE_SDK_DIRECTORY="$CLAUDE_KEEPER_TMP/provider"
mkdir -p "$CLAUDE_KEEPER_TMP/build" "$HYPER_CLAUDE_SDK_DIRECTORY/sdk/0.3.337/node_modules/@anthropic-ai"
ln -s "$HYPER_DIR/node_modules" "$CLAUDE_KEEPER_TMP/node_modules"
ln -s "$HYPER_DIR/node_modules" "$CLAUDE_KEEPER_TMP/build/node_modules"
ln -s "$HYPER_DIR/node_modules/@anthropic-ai/claude-agent-sdk" "$HYPER_CLAUDE_SDK_DIRECTORY/sdk/0.3.337/node_modules/@anthropic-ai/claude-agent-sdk"
printf '0.3.337' > "$HYPER_CLAUDE_SDK_DIRECTORY/sdk/0.3.337/complete"
printf '{"type":"module"}' > "$CLAUDE_KEEPER_TMP/build/package.json"
python3 - <<'PY'
import json, os
hyper = os.environ['HYPER_DIR']
scratch = os.environ['CLAUDE_KEEPER_TMP']
config = {
    'extends': hyper + '/tsconfig.json',
    'compilerOptions': {
        'outDir': scratch + '/build',
        'declaration': False,
        'sourceMap': False,
        'typeRoots': [hyper + '/../../node_modules/@types'],
    },
    'exclude': [hyper + '/src/**/*.test.ts', hyper + '/src/**/test/**'],
}
with open(scratch + '/tsconfig.json', 'w') as out:
    json.dump(config, out)
PY
pnpm exec tsc -p "$CLAUDE_KEEPER_TMP/tsconfig.json"
HYPER_CLAUDE_LIVE=1 pnpm exec vitest run src/providers/claude/test/live.test.ts --maxWorkers=1
HYPER_CLAUDE_LIVE=1 pnpm exec vitest run src/providers/claude/test/live-restart.test.ts --maxWorkers=1
```

`HYPER_CLAUDE_SDK_DIRECTORY` is the provider root, not the SDK package
itself. The worker loader expects `<root>/sdk/0.3.337/complete` and
`<root>/sdk/0.3.337/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`.
The recipe links the installed workspace SDK; it does not install an SDK or
read a credential file. The worker inherits the cleaned session environment
from `ClaudeEnvironment.base`; SDK credentials never go into worker frames.
A failed two-host run retains its temporary session and keeper record under
`/tmp` (the path is printed) for diagnosis. Remove the scratch directories
after reviewing them.
