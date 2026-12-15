/**
 * OBS desktop audio ducking while Hex dictation records.
 *
 * `DuckEffects` owns the serialized OBS + crash-recovery steps; `duckSetup` is
 * the small XState machine that coordinates dictation events, OBS reconnects,
 * manual volume overrides, and shutdown rollback.
 */
import { createEffectLogic, setupEffect } from "@xstate/effect"
import { Context, Effect, Layer, Option, Schema, Semaphore } from "effect"
import { DEFAULT_DUCK_VOLUME, Hex, parseDuckVolume } from "./hex.ts"
import { Obs } from "./obs.ts"
import { RecoveryStore } from "./recovery.ts"

export const ActiveDuck = Schema.Struct({
  inputName: Schema.String,
  priorVolumeMul: Schema.Finite,
  duckedVolumeMul: Schema.Finite,
})
export type ActiveDuck = typeof ActiveDuck.Type

export type ReconcileResult = "ducked" | "overridden"

/** Float32-tolerant comparison for OBS linear volume multipliers. */
export const volumesMatch = (a: number, b: number): boolean =>
  Math.abs(a - b) <= Math.max(1e-4, Math.abs(b) * 1e-3)

const Empty = Schema.Struct({})

export class DuckEffects extends Context.Service<
  DuckEffects,
  {
    /** Read current OBS desktop volume, persist recovery, and apply the duck. */
    readonly apply: (configuredDuckVolume: number | null) => Effect.Effect<ActiveDuck | null>
    /** Restore `priorVolumeMul` if OBS is still at `duckedVolumeMul`. Returns `false` if OBS is unreachable. */
    readonly restore: (duck: ActiveDuck) => Effect.Effect<boolean>
    /** After OBS reconnects mid-duck, keep/re-apply the duck or stand down if the user changed volume. */
    readonly reconcile: (duck: ActiveDuck) => Effect.Effect<ReconcileResult>
    /** Remove any persisted `desktopDuck` entry (e.g. after the user manually overrides the volume). */
    readonly clearRecovery: Effect.Effect<void>
    /** On engine shutdown, restore any persisted duck if OBS is reachable; else keep it for next start. */
    readonly rollback: Effect.Effect<void>
  }
>()("omarchy-obs-stream/DuckEffects") {
  static readonly layer = Layer.effect(
    DuckEffects,
    Effect.gen(function* () {
      const obs = yield* Obs
      const hex = yield* Hex
      const store = yield* RecoveryStore
      const lock = Semaphore.makeUnsafe(1)

      const dropRecovery = store
        .modify((snapshot) => {
          const { desktopDuck: _done, ...rest } = snapshot
          return rest
        })
        .pipe(Effect.ignore)

      const resolveFactor = (configured: number | null) =>
        Effect.gen(function* () {
          const override = configured === null ? Option.none<number>() : parseDuckVolume(configured)
          if (Option.isSome(override)) return override.value
          const fromHex = yield* hex.readDuckVolume
          return Option.getOrElse(fromHex, () => DEFAULT_DUCK_VOLUME)
        })

      const restoreUnlocked = (duck: ActiveDuck): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const current = yield* obs.getDesktopVolume(duck.inputName)
          if (Option.isNone(current)) return false
          // Only restore when OBS is still at our ducked volume; a manual user change always wins.
          if (volumesMatch(current.value.volumeMul, duck.duckedVolumeMul)) {
            const restored = yield* obs.setDesktopVolume(duck.priorVolumeMul, duck.inputName)
            if (restored !== "applied") return false
          }
          yield* dropRecovery
          return true
        })

      const apply = (configuredDuckVolume: number | null): Effect.Effect<ActiveDuck | null> =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* obs.getDesktopVolume()
            if (Option.isNone(current)) return null
            const factor = yield* resolveFactor(configuredDuckVolume)
            const priorVolumeMul = current.value.volumeMul
            const duckedVolumeMul = priorVolumeMul * factor
            if (volumesMatch(duckedVolumeMul, priorVolumeMul)) return null
            const duck: ActiveDuck = {
              inputName: current.value.inputName,
              priorVolumeMul,
              duckedVolumeMul,
            }
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const persisted = yield* store
                  .modify((snapshot) => ({ ...snapshot, desktopDuck: duck }))
                  .pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  )
                if (!persisted) return null
                const outcome = yield* obs.setDesktopVolume(duck.duckedVolumeMul, duck.inputName)
                if (outcome === "rejected") {
                  yield* dropRecovery
                  return null
                }
                // On "applied" or "uncertain" (socket lost after sending), keep recovery so
                // reconnect, dictation end, or next startup can reconcile and restore if OBS applied it.
                return duck
              }),
            )
          }),
        )

      const restore = (duck: ActiveDuck) => lock.withPermits(1)(Effect.uninterruptible(restoreUnlocked(duck)))

      const reconcile = (duck: ActiveDuck): Effect.Effect<ReconcileResult> =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* obs.getDesktopVolume(duck.inputName)
            if (Option.isNone(current)) return "ducked" satisfies ReconcileResult
            if (volumesMatch(current.value.volumeMul, duck.duckedVolumeMul)) {
              return "ducked" satisfies ReconcileResult
            }
            if (volumesMatch(current.value.volumeMul, duck.priorVolumeMul)) {
              yield* obs.setDesktopVolume(duck.duckedVolumeMul, duck.inputName)
              return "ducked" satisfies ReconcileResult
            }
            // OBS volume is neither our ducked nor prior value: the user changed it while we were away.
            yield* dropRecovery
            return "overridden" satisfies ReconcileResult
          }),
        )

      const clearRecovery = lock.withPermits(1)(dropRecovery)

      const rollback = lock.withPermits(1)(
        Effect.gen(function* () {
          const loaded = yield* store.load
          if (Option.isNone(loaded) || loaded.value.desktopDuck === undefined) return
          yield* restoreUnlocked(loaded.value.desktopDuck)
        }),
      )

      return DuckEffects.of({ apply, restore, reconcile, clearRecovery, rollback })
    }),
  )
}

export const DuckContext = Schema.Struct({
  enabled: Schema.Boolean,
  configuredDuckVolume: Schema.NullOr(Schema.Finite),
  obsConnected: Schema.Boolean,
  desktopAvailable: Schema.Boolean,
  hexDictating: Schema.Boolean,
  duck: Schema.NullOr(ActiveDuck),
  userOverridden: Schema.Boolean,
})
export type DuckContext = typeof DuckContext.Type

export const DuckInput = Schema.Struct({
  enabled: Schema.Boolean,
  configuredDuckVolume: Schema.NullOr(Schema.Finite),
  recoveredDuck: Schema.NullOr(ActiveDuck),
})
export type DuckInput = typeof DuckInput.Type

const applyDuck = createEffectLogic({
  schemas: { input: Schema.Struct({ configuredDuckVolume: Schema.NullOr(Schema.Finite) }) },
  effect: ({ input }) => DuckEffects.use((effects) => effects.apply(input.configuredDuckVolume)),
})

const restoreDuck = createEffectLogic({
  schemas: { input: Schema.Struct({ duck: ActiveDuck }) },
  effect: ({ input }) => DuckEffects.use((effects) => effects.restore(input.duck)),
})

const reconcileDuck = createEffectLogic({
  schemas: { input: Schema.Struct({ duck: ActiveDuck }) },
  effect: ({ input }) => DuckEffects.use((effects) => effects.reconcile(input.duck)),
})

const rollbackDuck = createEffectLogic({
  schemas: { input: Empty },
  effect: () => DuckEffects.use((effects) => effects.rollback),
})

const canDuck = (context: DuckContext): boolean =>
  context.enabled &&
  context.obsConnected &&
  context.desktopAvailable &&
  context.hexDictating &&
  !context.userOverridden

export const duckSetup = setupEffect({
  schemas: {
    context: DuckContext,
    input: DuckInput,
    events: {
      OBS_STATE_CHANGED: Schema.Struct({
        connected: Schema.Boolean,
        desktopAvailable: Schema.Boolean,
      }),
      OBS_VOLUME_CHANGED: Schema.Struct({
        inputName: Schema.String,
        volumeMul: Schema.Finite,
      }),
      HEX_DICTATING: Empty,
      HEX_IDLE: Empty,
      SHUTDOWN: Empty,
    },
    actions: {
      clearRecovery: { params: Empty },
    },
  },
  actions: {
    clearRecovery: () => DuckEffects.use((effects) => effects.clearRecovery),
  },
  actors: { applyDuck, restoreDuck, reconcileDuck, rollbackDuck },
}).createMachine({
  context: ({ input }) => ({
    enabled: input.enabled,
    configuredDuckVolume: input.configuredDuckVolume,
    obsConnected: false,
    desktopAvailable: false,
    hexDictating: false,
    duck: input.recoveredDuck,
    userOverridden: false,
  }),
  initial: "boot",
  states: {
    boot: {
      always: ({ context }) => ({
        target: context.duck !== null ? "pendingRestore" : "idle",
      }),
    },
    idle: {
      on: {
        OBS_STATE_CHANGED: ({ context, event }) => {
          const next: DuckContext = {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          }
          return canDuck(next) ? { target: "ducking", context: next } : { context: next }
        },
        HEX_DICTATING: ({ context }) => {
          const next: DuckContext = { ...context, hexDictating: true, userOverridden: false }
          return canDuck(next) ? { target: "ducking", context: next } : { context: next }
        },
        HEX_IDLE: ({ context }) => ({
          context: { ...context, hexDictating: false, userOverridden: false },
        }),
        SHUTDOWN: { target: "stopped" },
      },
    },
    ducking: {
      invoke: {
        src: "applyDuck",
        input: ({ context }) => ({ configuredDuckVolume: context.configuredDuckVolume }),
        onDone: ({ context, event }) => {
          const duck = event.output
          if (duck === null) return { target: "idle" }
          if (!context.hexDictating) {
            return {
              target: context.obsConnected ? "restoring" : "pendingRestore",
              context: { ...context, duck },
            }
          }
          return { target: "ducked", context: { ...context, duck } }
        },
        onError: { target: "idle" },
      },
      on: {
        OBS_STATE_CHANGED: ({ context, event }) => ({
          context: {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          },
        }),
        HEX_DICTATING: ({ context }) => ({
          context: { ...context, hexDictating: true, userOverridden: false },
        }),
        HEX_IDLE: ({ context }) => ({
          context: { ...context, hexDictating: false },
        }),
        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    ducked: {
      on: {
        HEX_IDLE: ({ context }) => ({
          target: context.obsConnected ? "restoring" : "pendingRestore",
          context: { ...context, hexDictating: false },
        }),
        OBS_VOLUME_CHANGED: ({ context, event, actions, self }, enq) => {
          if (
            context.duck === null ||
            event.inputName !== context.duck.inputName ||
            volumesMatch(event.volumeMul, context.duck.duckedVolumeMul)
          ) {
            return undefined
          }
          enq(actions.clearRecovery, { self })
          return {
            target: "idle",
            context: { ...context, duck: null, userOverridden: true },
          }
        },
        OBS_STATE_CHANGED: ({ context, event }) => {
          const reconnected = !context.obsConnected && event.connected
          const next: DuckContext = {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          }
          if (reconnected && event.desktopAvailable && context.hexDictating && context.duck !== null) {
            return { target: "reconciling", context: next }
          }
          return { context: next }
        },
        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    reconciling: {
      invoke: {
        src: "reconcileDuck",
        input: ({ context }) => ({ duck: context.duck! }),
        onDone: ({ context, event }) => {
          if (event.output === "overridden") {
            return {
              target: "idle",
              context: { ...context, duck: null, userOverridden: context.hexDictating },
            }
          }
          if (!context.hexDictating) {
            return { target: context.obsConnected ? "restoring" : "pendingRestore" }
          }
          return { target: "ducked" }
        },
        onError: { target: "ducked" },
      },
      on: {
        OBS_STATE_CHANGED: ({ context, event }) => ({
          context: {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          },
        }),
        HEX_DICTATING: ({ context }) => ({
          context: { ...context, hexDictating: true },
        }),
        HEX_IDLE: ({ context }) => ({
          context: { ...context, hexDictating: false },
        }),
        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    pendingRestore: {
      on: {
        OBS_STATE_CHANGED: ({ context, event }) => {
          const next: DuckContext = {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          }
          if (event.connected && context.duck !== null) {
            return {
              target: context.hexDictating && context.enabled ? "reconciling" : "restoring",
              context: next,
            }
          }
          return { context: next }
        },
        HEX_DICTATING: ({ context }) => {
          const next: DuckContext = { ...context, hexDictating: true, userOverridden: false }
          return context.obsConnected && context.enabled && context.duck !== null
            ? { target: "reconciling", context: next }
            : { context: next }
        },
        HEX_IDLE: ({ context }) => ({
          context: { ...context, hexDictating: false, userOverridden: false },
        }),
        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    restoring: {
      invoke: {
        src: "restoreDuck",
        input: ({ context }) => ({ duck: context.duck! }),
        onDone: ({ context, event }) => {
          if (!event.output) return { target: "pendingRestore" }
          const cleared: DuckContext = { ...context, duck: null }
          return canDuck(cleared)
            ? { target: "ducking", context: cleared }
            : { target: "idle", context: cleared }
        },
        onError: { target: "pendingRestore" },
      },
      on: {
        OBS_STATE_CHANGED: ({ context, event }) => ({
          context: {
            ...context,
            obsConnected: event.connected,
            desktopAvailable: event.desktopAvailable,
          },
        }),
        HEX_DICTATING: ({ context }) => ({
          context: { ...context, hexDictating: true, userOverridden: false },
        }),
        HEX_IDLE: ({ context }) => ({
          context: { ...context, hexDictating: false },
        }),
        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    shuttingDown: {
      invoke: {
        src: "rollbackDuck",
        input: () => ({}),
        onDone: { target: "stopped" },
        onError: { target: "stopped" },
      },
    },
    stopped: { type: "final" },
  },
})
