set shell := ["bash", "-euo", "pipefail", "-c"]

# List recipes.
default:
    @just --list

# Install pinned dependencies.
setup:
    pnpm install --frozen-lockfile

# Typecheck with tsrs --noEmit --fast.
typecheck:
    pnpm run typecheck

# Lint with executor/* and @xstate/effect/oxlint. Warnings fail the run.
lint:
    pnpm run lint

# Check formatting. Run `just fmt` to fix.
format:
    pnpm run format

fmt:
    pnpm run fmt

# Run @effect/vitest suites (never `bun test`).
test:
    pnpm run test

# Check TLA+ protocol model (safety, liveness, weaker assumption, guard flips).
spec:
    pnpm run spec

# Build self-contained bin/obs-bridge.mjs bundle via Rolldown and smoke-test it offline.
build:
    pnpm run build
    bin="$PWD/bin/obs-bridge.mjs" && (cd / && env -i PATH="$PATH" HOME=/nonexistent OBS_WS_CONFIG=/nonexistent "$bin" --status | grep -q '"connected": false')

# Verify committed bin/obs-bridge.mjs matches source cleanly.
build-check:
    pnpm run build:check

# Everything CI runs.
check: typecheck lint format spec build-check test
