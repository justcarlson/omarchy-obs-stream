import { Context, Effect, FileSystem, Layer, Option, Semaphore } from "effect"
import { loadPrivacyConfig } from "./config.ts"
import { Hygiene } from "./hygiene.ts"
import { buildPlan, Hyprland, ruleCount, type HyprlandError } from "./hyprland.ts"
import { Paths } from "./paths.ts"
import { hasStreamModeEntries, RecoveryStore } from "./recovery.ts"

/** What Stream Mode changed on the desktop. The machine copies this into its context. */
export interface StreamModeReport {
  readonly cloakedRuleCount: number
  readonly cloakedWindowCount: number
  readonly focusedWindowCloaked: boolean
  readonly dndActive: boolean
  readonly stayAwakeActive: boolean
  readonly barCloaked: boolean
  /** One short message per failed step. A failure never stops the other steps. */
  readonly failures: ReadonlyArray<string>
}

/** The compositor part of a report: what the cloak rules cover. */
export type CloakReport = Omit<StreamModeReport, "dndActive" | "stayAwakeActive" | "barCloaked">

/**
 * Turns the desktop privacy changes on and off. Calls run one at a time, so a
 * quick on/off/on never interleaves two sets of changes.
 */
export class StreamModeEffects extends Context.Service<
  StreamModeEffects,
  {
    /** Cloak rules on, then Do Not Disturb, stay-awake, night light and chat audio. */
    readonly enter: Effect.Effect<StreamModeReport>
    /** Undo everything recorded in the snapshot and everything in the current plan. */
    readonly exit: Effect.Effect<StreamModeReport>
    /** Undo what a crashed run left behind. `None` when there is nothing to undo. */
    readonly recover: Effect.Effect<Option.Option<StreamModeReport>>
    /** Turn the cloak rules on again after Hyprland reloaded its config. */
    readonly reapply: Effect.Effect<CloakReport>
    /** Tag or untag the focused window. `rulesActive` says whether Stream Mode rules are on. */
    readonly toggleFocusedWindow: (rulesActive: boolean) => Effect.Effect<
      {
        readonly cloaked: boolean
        readonly focusedWindowCloaked: boolean
        readonly cloakedWindowCount: number
      },
      HyprlandError
    >
    /** Recount cloaked windows. */
    readonly refreshWindows: (rulesActive: boolean) => Effect.Effect<{
      readonly cloakedWindowCount: number
      readonly focusedWindowCloaked: boolean
    }>
  }
>()("omarchy-obs-stream/StreamModeEffects") {
  static readonly layer = Layer.effect(
    StreamModeEffects,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Paths
      const hyprland = yield* Hyprland
      const hygiene = yield* Hygiene
      const store = yield* RecoveryStore
      const lock = Semaphore.makeUnsafe(1)

      const plan = loadPrivacyConfig.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Paths, paths),
        Effect.map((config) => ({ config, plan: buildPlan(config) })),
      )

      const describe = (failure: HyprlandError) => failure.message

      const enter = Effect.gen(function* () {
        const { config, plan: cloakPlan } = yield* plan
        const failures: Array<string> = []
        // Hide first: the screen is the thing a viewer sees right away.
        const cloaked = yield* hyprland.enable(cloakPlan).pipe(
          Effect.as(true),
          Effect.catch((error) => {
            failures.push(`cloak: ${describe(error)}`)
            return Effect.succeed(false)
          }),
        )
        const hygieneReport = yield* hygiene.enter({
          dnd: config.dnd ?? true,
          stayAwake: config.stayAwake ?? true,
          hideBar: config.cloakBar ?? true,
          disableNightlight: config.disableNightlight ?? true,
          muteChatAudio: config.muteChatAudio ?? true,
        })
        failures.push(...hygieneReport.failures)
        const windows = yield* hyprland.inspect(cloakPlan, cloaked)
        return {
          cloakedRuleCount: cloaked ? ruleCount(cloakPlan) : 0,
          cloakedWindowCount: windows.cloakedWindowCount,
          focusedWindowCloaked: windows.focusedWindowCloaked,
          dndActive: hygieneReport.dndActive,
          stayAwakeActive: hygieneReport.stayAwakeActive,
          barCloaked: hygieneReport.barHidden,
          failures,
        } satisfies StreamModeReport
      })

      const exit = Effect.gen(function* () {
        const { plan: cloakPlan } = yield* plan
        const failures: Array<string> = []
        const stillCloaked = yield* hyprland.disable(cloakPlan).pipe(
          Effect.as(false),
          Effect.catch((error) => {
            failures.push(`cloak: ${describe(error)}`)
            return Effect.succeed(true)
          }),
        )
        const hygieneReport = yield* hygiene.exit
        failures.push(...hygieneReport.failures)
        const windows = yield* hyprland.inspect(cloakPlan, false)
        return {
          cloakedRuleCount: stillCloaked ? ruleCount(cloakPlan) : 0,
          cloakedWindowCount: windows.cloakedWindowCount,
          focusedWindowCloaked: windows.focusedWindowCloaked,
          dndActive: hygieneReport.dndActive,
          stayAwakeActive: hygieneReport.stayAwakeActive,
          barCloaked: hygieneReport.barHidden,
          failures,
        } satisfies StreamModeReport
      })

      return StreamModeEffects.of({
        enter: lock.withPermits(1)(enter),
        exit: lock.withPermits(1)(exit),
        recover: lock.withPermits(1)(
          Effect.gen(function* () {
            const leftover = yield* store.load
            if (Option.isNone(leftover) || !hasStreamModeEntries(leftover.value)) {
              return Option.none<StreamModeReport>()
            }
            return Option.some(yield* exit)
          }),
        ),
        reapply: lock.withPermits(1)(
          Effect.gen(function* () {
            const { plan: cloakPlan } = yield* plan
            const failures: Array<string> = []
            const cloaked = yield* hyprland.enable(cloakPlan).pipe(
              Effect.as(true),
              Effect.catch((error) => {
                failures.push(`cloak: ${describe(error)}`)
                return Effect.succeed(false)
              }),
            )
            const windows = yield* hyprland.inspect(cloakPlan, cloaked)
            return {
              cloakedRuleCount: cloaked ? ruleCount(cloakPlan) : 0,
              cloakedWindowCount: windows.cloakedWindowCount,
              focusedWindowCloaked: windows.focusedWindowCloaked,
              failures,
            } satisfies CloakReport
          }),
        ),
        toggleFocusedWindow: (rulesActive) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const { plan: cloakPlan } = yield* plan
              const cloaked = yield* hyprland.toggleFocusedWindow
              const windows = yield* hyprland.inspect(cloakPlan, rulesActive)
              return {
                cloaked,
                focusedWindowCloaked: windows.focusedWindowCloaked,
                cloakedWindowCount: windows.cloakedWindowCount,
              }
            }),
          ),
        refreshWindows: (rulesActive) =>
          Effect.gen(function* () {
            const { plan: cloakPlan } = yield* plan
            return yield* hyprland.inspect(cloakPlan, rulesActive)
          }),
      })
    }),
  )
}
