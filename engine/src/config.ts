import { Effect, FileSystem } from "effect"
import { Paths } from "./paths.ts"
import { decodePrivacyConfig, type PrivacyConfig } from "./protocol.ts"

export const DEFAULT_PANIC_SCENE = "Be Right Back"

/**
 * Read `obs-stream-privacy.json`. A missing, unreadable or invalid file gives
 * the defaults, which cloak the most: a typo never turns privacy off.
 */
export const loadPrivacyConfig: Effect.Effect<PrivacyConfig, never, FileSystem.FileSystem | Paths> =
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { privacyConfig } = yield* Paths
    return yield* fs.readFileString(privacyConfig).pipe(
      Effect.flatMap(decodePrivacyConfig),
      Effect.orElseSucceed((): PrivacyConfig => ({})),
    )
  })
