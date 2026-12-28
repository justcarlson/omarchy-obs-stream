/**
 * Twin behavioral tests for `spec/ObsBridgeTimer.tla` guard flips:
 * - `no-resend-guard` + `sync-toggle-guard`
 * - `stale-timer-guard`
 * - `clear-before-hide-guard`
 */
import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { createEffectActor, send, sendAndAwait, waitFor } from "@xstate/effect"
import { Effect, Layer, Option, Stream } from "effect"
import {
  isCurrentHideGen,
  Obs,
  obsLifecycleSetup,
  ObsTransport,
  type PendingHide,
} from "../engine/src/obs.ts"
import { Paths } from "../engine/src/paths.ts"
import type { ObsState } from "../engine/src/protocol.ts"
import { eventually, makeEnv } from "../engine/test/support/harness.ts"

const makeFakeTransport = (options: {
  readonly reconcileOutcome?: () => Effect.Effect<void>
  readonly pendingHideStillVisible?: boolean
  readonly onReconcile?: (pending: PendingHide) => void
}) => {
  let synced = 0
  return {
    synced: () => synced,
    layer: Layer.succeed(
      ObsTransport,
      ObsTransport.of({
        connect: (generation) => Effect.succeed({ _tag: "Connected" as const, generation }),
        sync: () => Effect.succeed({ pendingHideStillVisible: options.pendingHideStillVisible ?? true }),
        onDisconnected: () => Effect.void,
        onSynced: () =>
          Effect.sync(() => {
            synced += 1
          }),
        reconcileHide: (_generation, pending) => {
          options.onReconcile?.(pending)
          return options.reconcileOutcome ? options.reconcileOutcome() : Effect.void
        },
      }),
    ),
  }
}

describe("ObsBridgeTimer protocol twins", () => {
  it.live("fences stale lower-third timer generations (stale-timer-guard)", () =>
    Effect.gen(function* () {
      const reconciled: Array<PendingHide> = []
      const fake = makeFakeTransport({
        onReconcile: (pending) => reconciled.push(pending),
      })
      const actor = yield* createEffectActor(obsLifecycleSetup, {
        input: { reconnectDelayMs: 60_000 },
      }).pipe(Effect.provide(fake.layer))

      yield* send(actor, { type: "CONNECT" })
      yield* waitFor(actor, (snap) => snap.matches("connected"), { timeout: "2 seconds" })

      // Gen 1 armed and confirmed.
      yield* sendAndAwait(actor, {
        type: "SHOW_ARMED",
        gen: 1,
        scene: "Main",
        itemId: 7,
        dueAt: 1000,
      })
      yield* sendAndAwait(actor, { type: "SHOW_CONFIRMED", gen: 1, dueAt: 1000 })

      // Gen 2 supersedes Gen 1 before Gen 1's queued timer fires.
      yield* sendAndAwait(actor, {
        type: "SHOW_ARMED",
        gen: 2,
        scene: "Main",
        itemId: 7,
        dueAt: 5000,
      })
      yield* sendAndAwait(actor, { type: "SHOW_CONFIRMED", gen: 2, dueAt: 5000 })

      // Stale Gen 1 timer tick arrives after Gen 2 is active.
      const pendingBefore = actor.getSnapshot().context.pendingHide
      expect(isCurrentHideGen(pendingBefore, 1)).toBe(false)
      expect(isCurrentHideGen(pendingBefore, 2)).toBe(true)
      yield* sendAndAwait(actor, { type: "HIDE_TIMER_FIRED", gen: 1, now: 2000 })
      expect(reconciled).toEqual([])
      expect(actor.getSnapshot().context.pendingHide?.gen).toBe(2)

      // Gen 2 timer tick fires once due and hides Gen 2.
      yield* sendAndAwait(actor, { type: "HIDE_TIMER_FIRED", gen: 2, now: 5000 })
      expect(reconciled).toHaveLength(1)
      expect(reconciled[0]?.gen).toBe(2)
      yield* sendAndAwait(actor, { type: "HIDE_CONFIRMED", gen: 2 })
      expect(actor.getSnapshot().context.pendingHide).toBeNull()
    }).pipe(Effect.scoped),
  )

  it.live(
    "retains pending hide across failures and disconnects until confirmed (clear-before-hide-guard)",
    () =>
      Effect.gen(function* () {
        const env = yield* makeEnv({
          obs: { failHideCount: 1 },
        })
        const obsLayer = Obs.layer({
          lowerThirdSource: "Lower Third",
          reconnectDelayMs: 120,
        }).pipe(Layer.provideMerge(Paths.layerFor(env.paths)), Layer.provideMerge(NodeServices.layer))

        yield* Effect.gen(function* () {
          const obs = yield* Obs
          const seenStates: Array<ObsState> = []
          yield* obs.changes.pipe(
            Stream.runForEach((s) => Effect.sync(() => seenStates.push(s))),
            Effect.forkScoped,
          )
          yield* obs.start
          yield* obs.maintain.pipe(Effect.forkScoped)
          yield* eventually("initial connected", () => seenStates.at(-1)?.connected === true)

          const shown = yield* obs.command({
            cmd: "trigger_lower_third",
            name: "Sam",
            role: "Host",
            hold: 1,
          })
          expect(Option.isSome(shown) && shown.value.ok).toBe(true)
          expect(env.obs.state.lowerThirdEnabled).toBe(true)

          // First hide request fails (failHideCount: 1); obligation must stay armed and retry until hidden.
          yield* eventually(
            "lower third hidden after retry",
            () => env.obs.state.lowerThirdEnabled === false,
            6000,
          )
          const hideRequests = env.obs
            .requestsOf("SetSceneItemEnabled")
            .filter((req) => req["sceneItemEnabled"] === false)
          expect(hideRequests.length).toBeGreaterThanOrEqual(2)
        }).pipe(Effect.scoped, Effect.provide(obsLayer))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("reconciles pending hide left across a disconnect during show (OwedIsFindable)", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { dropAfterRequest: ["SetSceneItemEnabled"] },
      })
      const obsLayer = Obs.layer({
        lowerThirdSource: "Lower Third",
        reconnectDelayMs: 120,
      }).pipe(Layer.provideMerge(Paths.layerFor(env.paths)), Layer.provideMerge(NodeServices.layer))

      yield* Effect.gen(function* () {
        const obs = yield* Obs
        const seenStates: Array<ObsState> = []
        yield* obs.changes.pipe(
          Stream.runForEach((s) => Effect.sync(() => seenStates.push(s))),
          Effect.forkScoped,
        )
        yield* obs.start
        yield* obs.maintain.pipe(Effect.forkScoped)
        yield* eventually("initial connected", () => seenStates.at(-1)?.connected === true)

        // Show succeeds on OBS, then socket drops before op=7 reply arrives.
        const res = yield* obs.command({
          cmd: "trigger_lower_third",
          name: "Sam",
          role: "Host",
          hold: 1,
        })
        expect(Option.isSome(res) && res.value.ok).toBe(false)
        expect(env.obs.state.lowerThirdEnabled).toBe(true)

        // After reconnect + sync + hold expiry, bridge reconciles and hides the overlay.
        yield* eventually("reconnected", () => env.obs.state.identified >= 2, 6000)
        yield* eventually(
          "reconciled hide after dropped show reply",
          () => env.obs.state.lowerThirdEnabled === false,
          6000,
        )
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    "never resends a toggle after lost reply and re-reads state on reconnect (no-resend-guard + sync-toggle-guard)",
    () =>
      Effect.gen(function* () {
        const env = yield* makeEnv({
          obs: { dropAfterRequest: ["ToggleInputMute"] },
        })
        const obsLayer = Obs.layer({
          lowerThirdSource: "Lower Third",
          reconnectDelayMs: 120,
        }).pipe(Layer.provideMerge(Paths.layerFor(env.paths)), Layer.provideMerge(NodeServices.layer))

        yield* Effect.gen(function* () {
          const obs = yield* Obs
          const seenStates: Array<ObsState> = []
          yield* obs.changes.pipe(
            Stream.runForEach((s) => Effect.sync(() => seenStates.push(s))),
            Effect.forkScoped,
          )
          yield* obs.start
          yield* obs.maintain.pipe(Effect.forkScoped)
          yield* eventually("connected", () => seenStates.at(-1)?.connected === true)
          expect((yield* obs.state).micMuted).toBe(false)

          // OBS flips micMuted to true then drops the socket before replying.
          const reply = yield* obs.command({ cmd: "toggle_mic" })
          expect(Option.isSome(reply) && reply.value.ok).toBe(false)
          expect((yield* obs.state).connected).toBe(false)
          expect(env.obs.state.micMuted).toBe(true)

          // Reconnect must re-read authoritative micMuted=true without resending ToggleInputMute.
          yield* eventually(
            "reconnected and synced",
            () => {
              const last = seenStates.at(-1)
              return last?.connected === true && env.obs.state.identified >= 2
            },
            6000,
          )
          expect((yield* obs.state).micMuted).toBe(true)
          expect(env.obs.requestsOf("ToggleInputMute")).toHaveLength(1)
          expect(env.obs.requestsOf("GetInputMute").length).toBeGreaterThanOrEqual(4)
        }).pipe(Effect.scoped, Effect.provide(obsLayer))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
