set shell := ["bash", "-euo", "pipefail", "-c"]

# List recipes.
default:
    @just --list

# Install pinned dependencies and patch tsc with the Effect language service.
setup:
    bun install --frozen-lockfile
    ./node_modules/.bin/effect-tsgo patch

# Typecheck with the Effect-aware compiler.
typecheck:
    ./node_modules/.bin/tsc --noEmit -p tsconfig.json

# Lint. Warnings fail the run.
lint:
    ./node_modules/.bin/oxlint --type-aware --deny-warnings engine vitest.config.ts

# Check formatting. Run `just fmt` to fix.
format:
    ./node_modules/.bin/oxfmt --check engine vitest.config.ts

fmt:
    ./node_modules/.bin/oxfmt engine vitest.config.ts

# Black-box tests through @effect/vitest, run under Bun (never `bun test`).
test:
    bun --bun ./node_modules/vitest/vitest.mjs run

# Regression suite for the Python bridge that stays as the fallback.
legacy:
    python3 tests/test_bridge.py

# Compile the engine into bin/obs-stream-engine and smoke-test it.
build:
    bun build --compile engine/src/main.ts --outfile bin/obs-stream-engine
    ./bin/obs-stream-engine --status | grep -q '"streamModeMode"'

# Everything CI runs.
check: typecheck lint format test legacy build
