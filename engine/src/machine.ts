/**
 * Stream Mode as a state machine. The machine only decides. Every desktop or
 * OBS change is a named action that runs afterwards and reports back with an
 * event, so the transitions stay pure and testable.
 */
import { Effect, Schema } from "effect"
import { createEffectLogic, setupEffect } from "@xstate/effect"
import { StreamModeEffects } from "./effects.ts"
import { Obs } from "./obs.ts"
import { StreamModeMode } from "./protocol.ts"

const Panic = Schema.Struct({ priorScene: Schema.String, priorMicMuted: Schema.Boolean })
export type Panic = typeof Panic.Type

const LastOp = Schema.Struct({ seq: Schema.Finite, ok: Schema.Boolean, message: Schema.String })
export type LastOp = typeof LastOp.Type

export const MachineContext = Schema.Struct({
  mode: StreamModeMode,
  /** Configured auto-activate default so toggling off a dry-run can re-arm auto. */
  autoActivate: Schema.Boolean,
  /** True while Stream Mode is on. Always derived by `deriveActive`. */
  active: Schema.Boolean,
  panicScene: Schema.String,
  panic: Schema.NullOr(Panic),
  obsConnected: Schema.Boolean,
  streaming: Schema.Boolean,
  recording: Schema.Boolean,
  currentScene: Schema.String,
  micMuted: Schema.Boolean,
  cloakedRuleCount: Schema.Finite,
  cloakedWindowCount: Schema.Finite,
  focusedWindowCloaked: Schema.Boolean,
  dndActive: Schema.Boolean,
  stayAwakeActive: Schema.Boolean,
  barCloaked: Schema.Boolean,
  /** The result of the last async step. `seq` goes up each time, so a caller can wait for it. */
  lastOp: LastOp,
})
export type MachineContext = typeof MachineContext.Type

export const MachineInput = Schema.Struct({
  autoActivate: Schema.Boolean,
  panicScene: Schema.String,
})
export type MachineInput = typeof MachineInput.Type

const Report = Schema.Struct({
  cloakedRuleCount: Schema.Finite,
  cloakedWindowCount: Schema.Finite,
  focusedWindowCloaked: Schema.Boolean,
  dndActive: Schema.Boolean,
  stayAwakeActive: Schema.Boolean,
  barCloaked: Schema.Boolean,
  failures: Schema.Array(Schema.String),
})

const Empty = Schema.Struct({})

/**
 * Stream Mode is on when the user turned it on by hand, or when it is `auto`
 * and OBS is live. Stopping OBS never turns off a manual Stream Mode.
 */
export const deriveActive = (
  context: Pick<MachineContext, "mode" | "obsConnected" | "streaming" | "recording">,
): boolean =>
  context.mode === "manual" ||
  (context.mode === "auto" && context.obsConnected && (context.streaming || context.recording))

export const initialContext = (input: MachineInput): MachineContext => {
  const base = {
    mode: input.autoActivate ? ("auto" as const) : ("off" as const),
    autoActivate: input.autoActivate,
    panicScene: input.panicScene,
    panic: null,
    obsConnected: false,
    streaming: false,
    recording: false,
    currentScene: "",
    micMuted: false,
    cloakedRuleCount: 0,
    cloakedWindowCount: 0,
    focusedWindowCloaked: false,
    dndActive: false,
    stayAwakeActive: false,
    barCloaked: false,
    lastOp: { seq: 0, ok: true, message: "" },
  }
  return { ...base, active: deriveActive(base) }
}

const nextOp = (context: MachineContext, ok: boolean, message: string): LastOp => ({
  seq: context.lastOp.seq + 1,
  ok,
  message,
})

const failureMessage = (failures: ReadonlyArray<string>) => failures.join("; ")

/** Undo everything on shutdown: the panic scene and mic, then the cloak and the desktop changes. */
const rollback = createEffectLogic({
  schemas: { input: Schema.Struct({ panic: Schema.NullOr(Panic), obsConnected: Schema.Boolean }) },
  effect: ({ input }) =>
    Effect.gen(function* () {
      const obs = yield* Obs
      const effects = yield* StreamModeEffects
      if (input.panic !== null && input.obsConnected) {
        yield* obs.panicRestore({ scene: input.panic.priorScene, micMuted: input.panic.priorMicMuted })
      }
      yield* effects.exit
    }),
})

export const streamModeSetup = setupEffect({
  schemas: {
    context: MachineContext,
    input: MachineInput,
    events: {
      OBS_STATE_CHANGED: Schema.Struct({
        connected: Schema.Boolean,
        streaming: Schema.Boolean,
        recording: Schema.Boolean,
        currentScene: Schema.String,
        micMuted: Schema.Boolean,
      }),
      TOGGLE_STREAM_MODE: Empty,
      SET_STREAM_MODE: Schema.Struct({ mode: StreamModeMode }),
      TOGGLE_PANIC: Empty,
      TOGGLE_WINDOW_CLOAK: Empty,
      HYPR_RELOADED: Empty,
      SHUTDOWN: Empty,
      // Results that background actions report back. XState rejects an internal event sent from an
      // action's `self`, so these are ordinary events that only this machine's own actions send.
      STREAM_MODE_REPORT: Schema.Struct({ report: Report, entered: Schema.Boolean }),
      CLOAK_REPORT: Schema.Struct({
        cloakedRuleCount: Schema.Finite,
        cloakedWindowCount: Schema.Finite,
        focusedWindowCloaked: Schema.Boolean,
        failures: Schema.Array(Schema.String),
      }),
      WINDOW_RESULT: Schema.Struct({
        ok: Schema.Boolean,
        message: Schema.String,
        cloakedWindowCount: Schema.Finite,
        focusedWindowCloaked: Schema.Boolean,
      }),
      PANIC_RESULT: Schema.Struct({
        ok: Schema.Boolean,
        message: Schema.String,
        engaging: Schema.Boolean,
      }),
    },
    actions: {
      enterStreamMode: { params: Empty },
      exitStreamMode: { params: Empty },
      reapplyCloak: { params: Empty },
      toggleWindowCloak: { params: Schema.Struct({ rulesActive: Schema.Boolean }) },
      engagePanic: { params: Schema.Struct({ scene: Schema.String }) },
      restorePanic: { params: Schema.Struct({ scene: Schema.String, micMuted: Schema.Boolean }) },
    },
  },
  actions: {
    enterStreamMode: ({ self }) =>
      StreamModeEffects.use((effects) => effects.enter).pipe(
        Effect.flatMap((report) =>
          Effect.sync(() => self.send({ type: "STREAM_MODE_REPORT", report, entered: true })),
        ),
      ),
    exitStreamMode: ({ self }) =>
      StreamModeEffects.use((effects) => effects.exit).pipe(
        Effect.flatMap((report) =>
          Effect.sync(() => self.send({ type: "STREAM_MODE_REPORT", report, entered: false })),
        ),
      ),
    reapplyCloak: ({ self }) =>
      StreamModeEffects.use((effects) => effects.reapply).pipe(
        Effect.flatMap((report) => Effect.sync(() => self.send({ type: "CLOAK_REPORT", ...report }))),
      ),
    toggleWindowCloak: ({ self, rulesActive }) =>
      StreamModeEffects.use((effects) => effects.toggleFocusedWindow(rulesActive)).pipe(
        Effect.match({
          onSuccess: (result) => ({
            ok: true,
            message: result.focusedWindowCloaked
              ? result.cloaked
                ? "Window hidden from capture"
                : "Window still hidden by Stream Mode rule"
              : "Window visible to capture",
            cloakedWindowCount: result.cloakedWindowCount,
            focusedWindowCloaked: result.focusedWindowCloaked,
          }),
          onFailure: (failure) => ({
            ok: false,
            message: failure.message,
            cloakedWindowCount: 0,
            focusedWindowCloaked: false,
          }),
        }),
        Effect.flatMap((result) => Effect.sync(() => self.send({ type: "WINDOW_RESULT", ...result }))),
      ),
    engagePanic: ({ self, scene }) =>
      Obs.use((obs) => obs.panicEngage(scene)).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => self.send({ type: "PANIC_RESULT", ...result, engaging: true })),
        ),
      ),
    restorePanic: ({ self, scene, micMuted }) =>
      Obs.use((obs) => obs.panicRestore({ scene, micMuted })).pipe(
        Effect.flatMap((result) =>
          Effect.sync(() => self.send({ type: "PANIC_RESULT", ...result, engaging: false })),
        ),
      ),
  },
  actors: { rollback },
}).createMachine({
  context: ({ input }) => initialContext(input),
  initial: "running",
  states: {
    running: {
      on: {
        OBS_STATE_CHANGED: ({ context, event, actions, self }, enq) => {
          const next: MachineContext = {
            ...context,
            obsConnected: event.connected,
            streaming: event.streaming,
            recording: event.recording,
            currentScene: event.currentScene,
            micMuted: event.micMuted,
          }
          // A panic ends when OBS goes away or the stream stops. Put the scene and mic back if we still can.
          const streamStopped = context.streaming && !event.streaming
          const panicEnds = context.panic !== null && (!event.connected || streamStopped)
          if (panicEnds && event.connected) {
            enq(actions.restorePanic, {
              self,
              scene: context.panic.priorScene,
              micMuted: context.panic.priorMicMuted,
            })
          }
          const active = deriveActive(next)
          if (active !== context.active)
            enq(active ? actions.enterStreamMode : actions.exitStreamMode, { self })
          const deactivated = context.active && !active
          if (deactivated && !panicEnds && context.panic !== null && event.connected) {
            enq(actions.restorePanic, {
              self,
              scene: context.panic.priorScene,
              micMuted: context.panic.priorMicMuted,
            })
          }
          const clearPanic = panicEnds || (deactivated && context.panic !== null)
          return { context: { ...next, active, panic: clearPanic ? null : context.panic } }
        },

        TOGGLE_STREAM_MODE: ({ context, actions, self }, enq) => {
          const obsLive = context.obsConnected && (context.streaming || context.recording)
          const nextMode = context.active ? (!obsLive && context.autoActivate ? "auto" : "off") : "manual"
          const change = applyMode(context, nextMode)
          if (change.changed) enq(change.active ? actions.enterStreamMode : actions.exitStreamMode, { self })
          if (change.restore !== null) {
            enq(actions.restorePanic, {
              self,
              scene: change.restore.priorScene,
              micMuted: change.restore.priorMicMuted,
            })
          }
          return { context: change.context }
        },

        SET_STREAM_MODE: ({ context, event, actions, self }, enq) => {
          const change = applyMode(context, event.mode)
          if (change.changed) enq(change.active ? actions.enterStreamMode : actions.exitStreamMode, { self })
          if (change.restore !== null) {
            enq(actions.restorePanic, {
              self,
              scene: change.restore.priorScene,
              micMuted: change.restore.priorMicMuted,
            })
          }
          return { context: change.context }
        },

        TOGGLE_PANIC: ({ context, actions, self }, enq) => {
          if (context.panic !== null) {
            if (context.obsConnected) {
              enq(actions.restorePanic, {
                self,
                scene: context.panic.priorScene,
                micMuted: context.panic.priorMicMuted,
              })
            }
            return { context: { ...context, panic: null } }
          }
          if (!context.obsConnected) {
            return { context: { ...context, lastOp: nextOp(context, false, "OBS not running") } }
          }
          enq(actions.engagePanic, { self, scene: context.panicScene })
          return {
            context: {
              ...context,
              panic: { priorScene: context.currentScene, priorMicMuted: context.micMuted },
            },
          }
        },

        TOGGLE_WINDOW_CLOAK: ({ context, actions, self }, enq) => {
          enq(actions.toggleWindowCloak, { self, rulesActive: context.active })
          return undefined
        },

        HYPR_RELOADED: ({ context, actions, self }, enq) => {
          if (context.active) enq(actions.reapplyCloak, { self })
          return undefined
        },

        STREAM_MODE_REPORT: ({ context, event }) => ({
          context: {
            ...context,
            cloakedRuleCount: event.report.cloakedRuleCount,
            cloakedWindowCount: event.report.cloakedWindowCount,
            focusedWindowCloaked: event.report.focusedWindowCloaked,
            dndActive: event.report.dndActive,
            stayAwakeActive: event.report.stayAwakeActive,
            barCloaked: event.report.barCloaked,
            lastOp: nextOp(
              context,
              event.report.failures.length === 0,
              failureMessage(event.report.failures),
            ),
          },
        }),

        CLOAK_REPORT: ({ context, event }) => ({
          context: {
            ...context,
            cloakedRuleCount: event.cloakedRuleCount,
            cloakedWindowCount: event.cloakedWindowCount,
            focusedWindowCloaked: event.focusedWindowCloaked,
            lastOp: nextOp(context, event.failures.length === 0, failureMessage(event.failures)),
          },
        }),

        WINDOW_RESULT: ({ context, event }) => ({
          context: {
            ...context,
            ...(event.ok
              ? {
                  cloakedWindowCount: event.cloakedWindowCount,
                  focusedWindowCloaked: event.focusedWindowCloaked,
                }
              : {}),
            lastOp: nextOp(context, event.ok, event.message),
          },
        }),

        PANIC_RESULT: ({ context, event }) => ({
          context: {
            ...context,
            panic: event.engaging && !event.ok ? null : context.panic,
            lastOp: nextOp(context, event.ok, event.message),
          },
        }),

        SHUTDOWN: { target: "shuttingDown" },
      },
    },
    shuttingDown: {
      invoke: {
        src: "rollback",
        input: ({ context }) => ({ panic: context.panic, obsConnected: context.obsConnected }),
        onDone: { target: "stopped" },
        // A rollback that fails still ends the run. The recovery snapshot stays for the next start.
        onError: { target: "stopped" },
      },
    },
    stopped: { type: "final" },
  },
})

/** The pure part of a mode change: the next context and whether Stream Mode started or stopped. */
function applyMode(context: MachineContext, mode: MachineContext["mode"]) {
  const next: MachineContext = { ...context, mode }
  const active = deriveActive(next)
  const deactivated = context.active && !active
  return {
    context: { ...next, active, panic: deactivated ? null : context.panic },
    changed: active !== context.active,
    active,
    restore: deactivated && context.panic !== null && context.obsConnected ? context.panic : null,
  }
}
