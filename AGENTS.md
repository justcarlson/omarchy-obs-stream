# Learning more about Effect

This repository uses Effect TypeScript v4. Read `node_modules/effect/AGENTS.md`
completely before writing Effect code. Consult the installed
`node_modules/effect/ai-docs` and `node_modules/effect/src` for API details.

## Code Review Rules

- Model multi-state lifecycles with explicit `@xstate/effect` transitions or
  `Schema.TaggedUnion` and exhaustive `Match.valueTags`. Avoid multi-state guard
  branching through `.state` comparisons or membership checks. Keep transitions
  pure and run OBS and desktop effects in named actions or actors.
- Preserve the newline-delimited JSON (NDJSON) contract shared by the QML plugin
  and both bridge entry points. Edit the bridge source and rebuild the bundle.
- After a lost OBS toggle reply, reconnect and read OBS state before reporting
  the outcome. Send each toggle at most once. Keep lower-third hide work pending
  until OBS confirms it is hidden or a newer generation supersedes it.
- Save Stream Mode recovery state before changing the desktop. Restore only the
  changes recorded for recovery and keep OBS credentials out of output and logs.
- Run `just check` before publishing changes.
