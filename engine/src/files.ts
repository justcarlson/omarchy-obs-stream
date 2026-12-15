import { Effect, FileSystem } from "effect"
import type { PlatformError } from "effect/PlatformError"

const dirname = (path: string): string => {
  const index = path.lastIndexOf("/")
  return index <= 0 ? "/" : path.slice(0, index)
}

/**
 * Write `data` to `path` through a temp file and a rename, so a reader never
 * sees a half-written file. The final file gets exactly `mode`.
 */
export const writeAtomic = (
  path: string,
  data: string,
  mode: number,
): Effect.Effect<void, PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    yield* fs.writeFileString(tmp, data, { mode })
    yield* fs.chmod(tmp, mode)
    yield* fs
      .rename(tmp, path)
      .pipe(Effect.tapError(() => fs.remove(tmp, { force: true }).pipe(Effect.ignore)))
  })
