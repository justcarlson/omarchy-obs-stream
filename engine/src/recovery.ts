import { Context, Effect, FileSystem, Layer, Option, Schema, Semaphore } from "effect"
import { writeAtomic } from "./files.ts"
import { Paths } from "./paths.ts"
import { decodeSnapshot, encodeSnapshot, type RecoverySnapshot } from "./protocol.ts"

export class RecoveryError extends Schema.TaggedError<RecoveryError, { readonly brand: unique symbol }>()(
  "RecoveryError",
  { message: Schema.String },
) {}

export const emptySnapshot = (createdAt: string): RecoverySnapshot => ({ version: 1, createdAt })

/** True when the snapshot has any Stream Mode desktop entries left to undo. */
export const hasStreamModeEntries = (snapshot: RecoverySnapshot): boolean =>
  snapshot.dnd !== undefined ||
  snapshot.stayAwake !== undefined ||
  snapshot.barHidden !== undefined ||
  snapshot.nightlight !== undefined ||
  (snapshot.mutedSinkInputs ?? []).length > 0 ||
  (snapshot.cloakRules ?? []).length > 0

/** True when the snapshot has nothing left to restore. */
export const isSettled = (snapshot: RecoverySnapshot): boolean =>
  !hasStreamModeEntries(snapshot) && snapshot.desktopDuck === undefined

/**
 * Crash-recovery snapshot on disk (`obs-stream-mode.json`, mode 0600).
 * Every change is written before the matching system change happens.
 */
export class RecoveryStore extends Context.Service<
  RecoveryStore,
  {
    /** `None` when there is no snapshot. A corrupt file counts as no snapshot and is removed. */
    readonly load: Effect.Effect<Option.Option<RecoverySnapshot>>
    /** Read-modify-write under a lock. An empty result deletes the file. */
    readonly modify: (
      change: (snapshot: RecoverySnapshot) => RecoverySnapshot,
    ) => Effect.Effect<void, RecoveryError>
  }
>()("omarchy-obs-stream/RecoveryStore") {
  static readonly layer = Layer.effect(
    RecoveryStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { snapshot: path } = yield* Paths
      const lock = Semaphore.makeUnsafe(1)

      const read = Effect.gen(function* () {
        const exists = yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
        if (!exists) return Option.none<RecoverySnapshot>()
        const text = yield* fs.readFileString(path).pipe(Effect.option)
        if (Option.isNone(text)) return Option.none<RecoverySnapshot>()
        const decoded = yield* decodeSnapshot(text.value).pipe(Effect.option)
        if (Option.isNone(decoded)) {
          yield* fs.remove(path, { force: true }).pipe(Effect.ignore)
          return Option.none<RecoverySnapshot>()
        }
        return decoded
      })

      const modify = (change: (snapshot: RecoverySnapshot) => RecoverySnapshot) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* read
            const base = Option.getOrElse(current, () => emptySnapshot(new Date().toISOString()))
            const next = change(base)
            if (isSettled(next)) {
              yield* fs.remove(path, { force: true })
              return
            }
            yield* writeAtomic(path, encodeSnapshot(next), 0o600)
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.mapError((failure) => new RecoveryError({ message: String(failure) })),
          ),
        )

      return RecoveryStore.of({ load: lock.withPermits(1)(read), modify })
    }),
  )
}
