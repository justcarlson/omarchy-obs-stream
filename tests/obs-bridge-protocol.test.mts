/**
 * Twin behavioral tests for `spec/ObsBridgeTimer.tla` guard flips:
 * - `no-resend-guard` + `sync-toggle-guard`
 * - `stale-timer-guard`
 * - `clear-before-hide-guard`
 */
import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { createEffectActor, send, sendAndAwait, waitFor } from "@xstate/effect"
import { Effect, Fiber, Layer, Option, Stream } from "effect"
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
  readonly toggleStateKnown?: boolean
  readonly onConnect?: () => void
  readonly onReconcile?: (pending: PendingHide) => void
}) => {
  let synced = 0
  return {
    synced: () => synced,
    layer: Layer.succeed(
      ObsTransport,
      ObsTransport.of({
        connect: (generation) => {
          options.onConnect?.()
          return Effect.succeed({ _tag: "Connected" as const, generation })
        },
        sync: () =>
          Effect.succeed({
            pendingHideStillVisible: options.pendingHideStillVisible ?? true,
            toggleStateKnown: options.toggleStateKnown ?? true,
          }),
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
      yield* sendAndAwait(actor, { type: "HIDE_TIMER_FIRED", gen: 1, now: 5000 })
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

  it.live("clears showInflight when replay preliminary hide fails so auto-hide retries", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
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

        const first = yield* obs.command({ cmd: "trigger_lower_third", name: "Sam", hold: 1 })
        expect(Option.isSome(first) && first.value.ok).toBe(true)
        expect(env.obs.state.lowerThirdEnabled).toBe(true)

        // Fail the replay's preliminary hide request once; auto-hide must still fire and hide it.
        env.obs.state.remainingHideFailures = 1
        const replay = yield* obs.command({ cmd: "trigger_lower_third", name: "Alex", hold: 1 })
        expect(Option.isSome(replay) && replay.value.ok).toBe(false)
        expect(env.obs.state.lowerThirdEnabled).toBe(true)

        yield* eventually(
          "auto-hidden after failed replay pre-hide",
          () => !env.obs.state.lowerThirdEnabled,
          6000,
        )
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("ignores a queued stale reconcileHide when a newer replay holds the lock", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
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

        // First trigger with hold=1s; hold=1s becomes due at ~2.2s.
        const first = yield* obs.command({ cmd: "trigger_lower_third", name: "First", hold: 1 })
        expect(Option.isSome(first) && first.value.ok).toBe(true)

        // Hold rpcLock inside SetInputSettings across the gen 1 deadline so tick queues reconcileHide(gen: 1).
        yield* Effect.sleep("2100 millis")
        env.obs.state.delayNextSetInputSettingsMs = 500
        const replayFiber = yield* obs
          .command({ cmd: "trigger_lower_third", name: "Second", hold: 4 })
          .pipe(Effect.forkScoped)
        const replay = yield* Fiber.join(replayFiber)
        expect(Option.isSome(replay) && replay.value.ok).toBe(true)
        const hidesBeforeWait = env.obs
          .requestsOf("SetSceneItemEnabled")
          .filter((req) => req["sceneItemEnabled"] === false).length
        yield* Effect.sleep("500 millis")
        const hidesAfterWait = env.obs
          .requestsOf("SetSceneItemEnabled")
          .filter((req) => req["sceneItemEnabled"] === false).length
        expect(hidesAfterWait).toBe(hidesBeforeWait)
        expect(env.obs.state.lowerThirdEnabled).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("does not hide an unrelated source when OBS reassigns a saved scene item ID", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: {
          dropAfterRequest: ["SetSceneItemEnabled"],
          sceneItemsByScene: {
            Main: [{ sourceName: "Lower Third", sceneItemId: 7, sceneItemEnabled: false }],
          },
        },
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

        // Show succeeds on OBS then drops before reply; pendingHide holds itemId 7 on Main.
        const shown = yield* obs.command({ cmd: "trigger_lower_third", name: "Sam", hold: 1 })
        expect(Option.isSome(shown) && shown.value.ok).toBe(false)

        // Before reconnect, OBS replaces item 7 with an unrelated Webcam source (enabled).
        env.obs.state.sceneItemsByScene.set("Main", [
          { sourceName: "Webcam", sceneItemId: 7, sceneItemEnabled: true },
        ])

        yield* eventually("reconnected", () => env.obs.state.identified >= 2, 6000)
        yield* Effect.sleep("2600 millis")

        const webcam = env.obs.state.sceneItemsByScene.get("Main")?.[0]
        expect(webcam?.sourceName).toBe("Webcam")
        expect(webcam?.sceneItemEnabled).toBe(true)
        expect(
          env.obs.requestsOf("SetSceneItemEnabled").filter((req) => req["sceneItemEnabled"] === false),
        ).toHaveLength(0)
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("keeps toggleUnknown true on reconnect when GetInputMute fails until read succeeds", () =>
    Effect.gen(function* () {
      let toggleStateKnown = false
      const dynamicLayer = Layer.succeed(
        ObsTransport,
        ObsTransport.of({
          connect: (generation) => Effect.succeed({ _tag: "Connected" as const, generation }),
          sync: () => Effect.succeed({ pendingHideStillVisible: false, toggleStateKnown }),
          onDisconnected: () => Effect.void,
          onSynced: () => Effect.void,
          reconcileHide: () => Effect.void,
        }),
      )
      const actor = yield* createEffectActor(obsLifecycleSetup, {
        input: { reconnectDelayMs: 60_000 },
      }).pipe(Effect.provide(dynamicLayer))

      yield* send(actor, { type: "CONNECT" })
      yield* waitFor(actor, (snap) => snap.matches("connected"), { timeout: "2 seconds" })
      yield* sendAndAwait(actor, { type: "TOGGLE_SENT", target: "mic" })
      yield* sendAndAwait(actor, { type: "TOGGLE_FAILED_UNKNOWN", target: "mic" })
      expect(actor.getSnapshot().context.toggleUnknown).toBe(true)

      yield* sendAndAwait(actor, { type: "DISCONNECTED", generation: 1, error: "" })
      yield* send(actor, { type: "CONNECT" })
      yield* waitFor(actor, (snap) => snap.matches("connected") && snap.context.connectSeq === 2, {
        timeout: "2 seconds",
      })
      expect(actor.getSnapshot().context.toggleUnknown).toBe(true)

      toggleStateKnown = true
      yield* sendAndAwait(actor, { type: "DISCONNECTED", generation: 2, error: "" })
      yield* send(actor, { type: "CONNECT" })
      yield* waitFor(actor, (snap) => snap.matches("connected") && snap.context.connectSeq === 3, {
        timeout: "2 seconds",
      })
      expect(actor.getSnapshot().context.toggleUnknown).toBe(false)
    }).pipe(Effect.scoped),
  )

  it.live(
    "does not clear toggleUnknown on an unrelated toggle_record until authoritative mic mute read succeeds",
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
          expect(yield* obs.toggleUnknown).toBe(false)

          // Fail the next GetInputMute (Mic/Aux) during reconnect sync after ToggleInputMute drops the socket.
          env.obs.state.remainingMuteFailures = 1
          const lostToggle = yield* obs.command({ cmd: "toggle_mic" })
          expect(Option.isSome(lostToggle) && lostToggle.value.ok).toBe(false)
          expect(yield* obs.toggleUnknown).toBe(true)

          yield* eventually(
            "reconnected with unknown mic state",
            () => seenStates.at(-1)?.connected === true && env.obs.state.identified >= 2,
            6000,
          )
          expect((yield* obs.state).micAvailable).toBe(false)
          expect(yield* obs.toggleUnknown).toBe(true)

          // An unrelated recording toggle must not clear toggleUnknown for the failed mic mute toggle.
          const rec = yield* obs.command({ cmd: "toggle_record" })
          expect(Option.isSome(rec) && rec.value.ok).toBe(true)
          expect((yield* obs.state).recording).toBe(true)
          expect(yield* obs.toggleUnknown).toBe(true)

          // Refresh where GetInputMute(Mic/Aux) still fails must also keep toggleUnknown true.
          env.obs.state.remainingMuteFailures = 1
          const failedRefresh = yield* obs.command({ cmd: "refresh" })
          expect(Option.isSome(failedRefresh) && failedRefresh.value.ok).toBe(true)
          expect(yield* obs.toggleUnknown).toBe(true)

          // Only an authoritative GetInputMute(Mic/Aux) read clears toggleUnknown and syncs micMuted=true.
          const okRefresh = yield* obs.command({ cmd: "refresh" })
          expect(Option.isSome(okRefresh) && okRefresh.value.ok).toBe(true)
          expect(yield* obs.toggleUnknown).toBe(false)
          expect((yield* obs.state).micAvailable).toBe(true)
          expect((yield* obs.state).micMuted).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(obsLayer))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("disables automatic reconnect timer when autoReconnect is false", () =>
    Effect.gen(function* () {
      let connects = 0
      const fake = makeFakeTransport({
        onConnect: () => {
          connects += 1
        },
      })
      const actor = yield* createEffectActor(obsLifecycleSetup, {
        input: { reconnectDelayMs: 20, autoReconnect: false },
      }).pipe(Effect.provide(fake.layer))

      yield* Effect.sleep("150 millis")
      expect(connects).toBe(0)
      expect(actor.getSnapshot().matches("idle")).toBe(true)
    }).pipe(Effect.scoped),
  )

  it.live("truncates lower-third names by Unicode code points without throwing URIError", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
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
        yield* eventually("connected", () => seenStates.at(-1)?.connected === true)

        const emojiName = `${"a".repeat(79)}🎙`
        const res = yield* obs.command({ cmd: "trigger_lower_third", name: emojiName, hold: 1 })
        expect(Option.isSome(res) && res.value.ok).toBe(true)
        expect(decodeURIComponent(env.obs.state.lowerThirdUrl)).toContain(`name=${emojiName}`)
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("does not let hiding Alt scene discharge Main scene pending hide", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: {
          sceneItemsByScene: {
            Main: [{ sourceName: "Lower Third", sceneItemId: 7, sceneItemEnabled: false }],
            "Screen + Cam": [{ sourceName: "Lower Third", sceneItemId: 12, sceneItemEnabled: true }],
          },
        },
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

        const shown = yield* obs.command({ cmd: "trigger_lower_third", name: "MainUser", hold: 1 })
        expect(Option.isSome(shown) && shown.value.ok).toBe(true)
        expect(env.obs.state.sceneItemsByScene.get("Main")?.[0]?.sceneItemEnabled).toBe(true)

        const switched = yield* obs.command({ cmd: "switch_scene", sceneName: "Screen + Cam" })
        expect(Option.isSome(switched) && switched.value.ok).toBe(true)

        // Hiding Alt scene (item 12) must NOT discharge Main scene's pending hide (item 7).
        const hidAlt = yield* obs.command({ cmd: "hide_lower_third" })
        expect(Option.isSome(hidAlt) && hidAlt.value.ok).toBe(true)
        expect(env.obs.state.sceneItemsByScene.get("Screen + Cam")?.[0]?.sceneItemEnabled).toBe(false)
        expect(env.obs.state.sceneItemsByScene.get("Main")?.[0]?.sceneItemEnabled).toBe(true)

        yield* eventually(
          "Main scene lower third still auto-hidden",
          () => env.obs.state.sceneItemsByScene.get("Main")?.[0]?.sceneItemEnabled === false,
          6000,
        )
      }).pipe(Effect.scoped, Effect.provide(obsLayer))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
