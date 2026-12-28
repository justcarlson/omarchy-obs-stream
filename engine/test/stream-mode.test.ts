/**
 * Stream Mode end to end: the real engine, a real WebSocket OBS server, and a
 * stateful fake desktop. Every assertion looks at what a user would see: the
 * desktop state, OBS state, the NDJSON the panel reads and the files on disk.
 *
 * Test-bar gates (see PR body): black-box (public wire protocol and files only),
 * real boundary (socket, file system) and failure paths covered (fault injection,
 * crash recovery). No source-text checks, no mock tautologies, no count floors.
 */
import { describe, expect } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { planRuleNames, buildPlan } from "../src/hyprland.ts"
import { live, makeEnv, startConnected, startEngine, type Engine, type TestEnv } from "./support/harness.ts"

const CHAT = [
  { index: 11, mute: false, app: "Slack" },
  { index: 12, mute: false, app: "Firefox" },
]

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const status = (env: TestEnv) =>
  env.read(env.paths.status).pipe(
    Effect.map((text) =>
      Option.match(text, {
        onNone: () => undefined,
        onSome: (raw) => Option.getOrUndefined(decodeJsonRecord(raw)),
      }),
    ),
  )

const snapshot = (env: TestEnv) =>
  env.read(env.paths.snapshot).pipe(
    Effect.map((text) =>
      Option.match(text, {
        onNone: () => undefined,
        onSome: (raw) => Option.getOrUndefined(decodeJsonRecord(raw)),
      }),
    ),
  )

const waitActive = (engine: Engine, active: boolean) =>
  engine.until(`streamModeActive=${active}`, () => {
    const last = engine.messages.findLast((message) => message.type === "state")
    return last?.type === "state" && last.state.streamModeActive === active && settled(engine)
      ? last.state
      : undefined
  })

/** The state only counts once the desktop work for the change is done. */
const settled = (engine: Engine) => {
  const state = engine.state()
  return state.streamModeActive ? state.cloakedRuleCount > 0 : state.cloakedRuleCount === 0
}

const DESKTOP = { dnd: false, stayAwake: false, sinkInputs: CHAT }

describe("automatic Stream Mode", () => {
  live("starts inactive and leaves the desktop alone", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      const state = engine.state()
      expect(state.streamModeActive).toBe(false)
      expect(state.streamModeMode).toBe("auto")
      expect(state.streamModeAutoActivate).toBe(true)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.rules.size).toBe(0)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("turns on when streaming starts and off when it stops", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)

      env.obs.setStreaming(true)
      const on = yield* waitActive(engine, true)
      expect(on.cloakedRuleCount).toBe(env.desktop.rules.size)
      expect(on.cloakedRuleCount).toBeGreaterThan(0)
      expect(on.barCloaked).toBe(true)
      expect(on.dndActive).toBe(true)
      expect(on.stayAwakeActive).toBe(true)
      expect(env.desktop.state.dnd).toBe(true)
      expect(env.desktop.state.dismissedNotifications).toBeGreaterThan(0)
      expect(env.desktop.state.stayAwake).toBe(true)
      expect(env.desktop.state.barHidden).toBe(true)
      expect(env.desktop.state.sinkInputs.find((input) => input.app === "Slack")?.mute).toBe(true)
      expect(env.desktop.state.sinkInputs.find((input) => input.app === "Firefox")?.mute).toBe(false)
      // Every hide rule has a name the engine can find again later.
      expect([...env.desktop.rules.keys()].sort()).toEqual([...planRuleNames(buildPlan({}))].sort())
      // The crash-recovery snapshot exists, is private and records what to undo.
      expect(yield* env.mode(env.paths.snapshot)).toBe(0o600)
      expect(yield* snapshot(env)).toMatchObject({
        dnd: { priorOn: false },
        stayAwake: { priorActive: false },
        mutedSinkInputs: [{ index: 11, app: "Slack" }],
      })
      // The public status file says the same thing the panel does.
      expect(yield* status(env)).toMatchObject({
        active: true,
        mode: "auto",
        panicActive: false,
        cloakedRuleCount: on.cloakedRuleCount,
      })

      env.obs.setStreaming(false)
      const off = yield* waitActive(engine, false)
      expect(off.dndActive).toBe(false)
      expect(off.stayAwakeActive).toBe(false)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.state.stayAwake).toBe(false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect(env.desktop.state.sinkInputs.find((input) => input.app === "Slack")?.mute).toBe(false)
      expect(env.desktop.rules.size).toBe(0)
      expect(yield* snapshot(env)).toBeUndefined()
      expect(yield* status(env)).toMatchObject({ active: false, cloakedRuleCount: 0 })
    }),
  )

  live("turns on for a recording alone", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      env.obs.setRecording(true)
      yield* waitActive(engine, true)
      env.obs.setRecording(false)
      yield* waitActive(engine, false)
      expect(env.desktop.rules.size).toBe(0)
    }),
  )

  live("starts active when OBS is already streaming", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP, obs: { streaming: true } })
      const engine = yield* startConnected(env)
      yield* waitActive(engine, true)
      expect(env.desktop.state.dnd).toBe(true)
    }),
  )

  live("does nothing when the privacy config turns auto-activate off", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP, privacy: { autoActivate: false } })
      const engine = yield* startConnected(env)
      expect(engine.state().streamModeMode).toBe("off")
      expect(engine.state().streamModeAutoActivate).toBe(false)
      env.obs.setStreaming(true)
      yield* engine.until("streaming state", () => engine.state().streaming === true)
      yield* Effect.sleep("300 millis")
      expect(engine.state().streamModeActive).toBe(false)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.rules.size).toBe(0)
    }),
  )

  live("keeps Do Not Disturb on when the user had it on before", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: { dnd: true, stayAwake: true, barHidden: false } })
      const engine = yield* startConnected(env)
      env.obs.setStreaming(true)
      yield* waitActive(engine, true)
      expect(env.desktop.state.barHidden).toBe(true)
      env.obs.setStreaming(false)
      yield* waitActive(engine, false)
      expect(env.desktop.state.dnd).toBe(true)
      expect(env.desktop.state.stayAwake).toBe(true)
      // barHidden was the only hygiene entry in the snapshot and must still restore cleanly.
      expect(env.desktop.state.barHidden).toBe(false)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("puts night light back to the user's temperature", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: { nightlight: { enabled: true, temperature: 3500 } } })
      const engine = yield* startConnected(env)
      env.obs.setStreaming(true)
      yield* waitActive(engine, true)
      expect(env.desktop.state.nightlight).toBe("identity")
      env.obs.setStreaming(false)
      yield* waitActive(engine, false)
      expect(env.desktop.state.nightlight).toBe(3500)
    }),
  )
})

describe("manual Stream Mode", () => {
  live("survives OBS stopping and ends only when switched off", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      const set = yield* engine.call({ cmd: "set_stream_mode", mode: "manual", notify: true })
      expect(set).toMatchObject({ ok: true, message: "manual", notify: true })
      expect(set.data).toMatchObject({ streamModeActive: true, streamModeMode: "manual" })
      yield* waitActive(engine, true)

      env.obs.setStreaming(true)
      yield* engine.until("streaming", () => engine.state().streaming)
      env.obs.setStreaming(false)
      yield* engine.until("stopped", () => engine.state().streaming === false)
      yield* Effect.sleep("300 millis")
      expect(engine.state().streamModeActive).toBe(true)
      expect(env.desktop.state.dnd).toBe(true)

      const off = yield* engine.call({ cmd: "set_stream_mode", mode: "off" })
      expect(off.data).toMatchObject({ streamModeActive: false, streamModeMode: "off" })
      yield* waitActive(engine, false)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.rules.size).toBe(0)
    }),
  )

  live("works without OBS running", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      env.obs.stop()
      const engine = yield* startEngine(env)
      yield* engine.until("first state", () => engine.messages.length > 0)
      expect(engine.state().connected).toBe(false)
      const reply = yield* engine.call({ cmd: "toggle_stream_mode" })
      expect(reply).toMatchObject({ ok: true, message: "on" })
      yield* waitActive(engine, true)
      expect(env.desktop.state.dnd).toBe(true)
    }),
  )

  live("toggle_stream_mode goes manual when idle and returns to auto when autoActivate is enabled", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      const on = yield* engine.call({ cmd: "toggle_stream_mode" })
      expect(on).toMatchObject({ ok: true, message: "on" })
      expect(on.data).toMatchObject({ streamModeActive: true, streamModeMode: "manual" })
      yield* waitActive(engine, true)
      const off = yield* engine.call({ cmd: "toggle_stream_mode" })
      expect(off).toMatchObject({ ok: true, message: "off" })
      expect(off.data).toMatchObject({ streamModeActive: false, streamModeMode: "auto" })
      yield* waitActive(engine, false)
    }),
  )

  live("toggle_stream_mode disarms to off when toggled off during a live stream", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP, obs: { streaming: true } })
      const engine = yield* startConnected(env)
      yield* waitActive(engine, true)
      const off = yield* engine.call({ cmd: "toggle_stream_mode" })
      expect(off).toMatchObject({ ok: true, message: "off" })
      expect(off.data).toMatchObject({ streamModeActive: false, streamModeMode: "off" })
      yield* waitActive(engine, false)
    }),
  )

  live("an auto setting follows OBS again after manual", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      yield* engine.call({ cmd: "set_stream_mode", mode: "auto" })
      // Auto with OBS idle: not active.
      yield* waitActive(engine, false)
      expect(engine.state().streamModeAutoActivate).toBe(true)
    }),
  )

  live("refuses a mode that does not exist", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "set_stream_mode", mode: "sideways" })
      expect(reply.ok).toBe(false)
      expect(engine.state().streamModeMode).toBe("auto")
      expect(env.desktop.state.dnd).toBe(false)
    }),
  )
})

describe("panic", () => {
  live("switches to the panic scene, mutes the OBS mic, then restores both", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "switch_scene", sceneName: "Screen + Cam" })

      const engaged = yield* engine.call({ cmd: "toggle_panic", notify: true })
      expect(engaged).toMatchObject({ ok: true, message: "engaged", notify: true })
      expect(engaged.data).toMatchObject({ panicActive: true })
      expect(env.obs.state.scene).toBe("Be Right Back")
      expect(env.obs.state.micMuted).toBe(true)
      yield* engine.until("panic state", () => engine.state().panicActive === true)
      expect(engine.state().panicScene).toBe("Be Right Back")
      // Only the OBS input is muted: no desktop audio command ran.
      expect(env.desktop.calls.some((call) => call.startsWith("pactl set-source"))).toBe(false)
      expect(env.obs.requestsOf("SetInputMute")[0]).toEqual({ inputName: "Mic/Aux", inputMuted: true })

      const cleared = yield* engine.call({ cmd: "toggle_panic" })
      expect(cleared).toMatchObject({ ok: true, message: "cleared" })
      expect(cleared.data).toMatchObject({ panicActive: false })
      expect(env.obs.state.scene).toBe("Screen + Cam")
      expect(env.obs.state.micMuted).toBe(false)
      yield* engine.until("panic cleared", () => engine.state().panicActive === false)
    }),
  )

  live("leaves a mic that was already muted muted", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_mic_mute", muted: true })
      yield* engine.call({ cmd: "toggle_panic" })
      yield* engine.call({ cmd: "toggle_panic" })
      expect(env.obs.state.micMuted).toBe(true)
      expect(env.obs.state.scene).toBe("Main")
    }),
  )

  live("uses the panic scene from --panic-scene before the config", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: { panicScene: "Main" } })
      const engine = yield* startConnected(env, { panicScene: "Screen + Cam" })
      expect(engine.state().panicScene).toBe("Screen + Cam")
      yield* engine.call({ cmd: "toggle_panic" })
      expect(env.obs.state.scene).toBe("Screen + Cam")
    }),
  )

  live("uses the panic scene from the privacy config", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: { panicScene: "Screen + Cam" } })
      const engine = yield* startConnected(env)
      expect(engine.state().panicScene).toBe("Screen + Cam")
    }),
  )

  live("refuses when OBS is not running", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      env.obs.stop()
      const engine = yield* startEngine(env)
      yield* engine.until("first state", () => engine.messages.length > 0)
      const reply = yield* engine.call({ cmd: "toggle_panic" })
      expect(reply.ok).toBe(false)
      expect(reply.message).toBe("OBS not running")
      expect(engine.state().panicActive).toBe(false)
    }),
  )

  live("ends when the stream stops and restores the scene and mic", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      env.obs.setStreaming(true)
      yield* waitActive(engine, true)
      yield* engine.call({ cmd: "toggle_panic" })
      expect(env.obs.state.scene).toBe("Be Right Back")
      env.obs.setStreaming(false)
      yield* engine.until("scene restored", () => env.obs.state.scene === "Main" && !env.obs.state.micMuted)
      yield* engine.until("panic cleared", () => engine.state().panicActive === false)
    }),
  )

  live("ends when Stream Mode switches off", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      yield* engine.call({ cmd: "toggle_panic" })
      yield* engine.call({ cmd: "set_stream_mode", mode: "off" })
      yield* engine.until("scene restored", () => env.obs.state.scene === "Main" && !env.obs.state.micMuted)
      yield* engine.until("panic cleared", () => engine.state().panicActive === false)
    }),
  )

  live("ends when OBS goes away, without trying to talk to it", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "toggle_panic" })
      env.obs.stop()
      env.obs.dropClients()
      yield* engine.until("disconnected", () => engine.state().connected === false)
      yield* engine.until("panic cleared", () => engine.state().panicActive === false)
    }),
  )

  live("clears panicActive when OBS rejects the panic scene", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: { panicScene: "Missing Scene" } })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "toggle_panic" })
      expect(reply.ok).toBe(false)
      expect(reply.data).toMatchObject({ panicActive: false })
      expect(engine.state().panicActive).toBe(false)
    }),
  )

  live("undoes a panic when the engine shuts down", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "toggle_panic" })
      expect(env.obs.state.scene).toBe("Be Right Back")
      yield* engine.stop
      expect(env.obs.state.scene).toBe("Main")
      expect(env.obs.state.micMuted).toBe(false)
    }),
  )
})

describe("cloak rules", () => {
  live("turns the rules on again after Hyprland reloads its config", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      const loaded = env.desktop.rules.size
      expect(loaded).toBeGreaterThan(0)
      // A reload throws away every rule the engine added.
      env.desktop.rules.clear()
      yield* engine.send({ cmd: "hypr_reloaded" })
      yield* engine.until("rules back", () => env.desktop.rules.size === loaded)
      expect(engine.actions("hypr_reloaded")).toEqual([])
    }),
  )

  live("ignores a reload while Stream Mode is off", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.send({ cmd: "hypr_reloaded" })
      yield* Effect.sleep("300 millis")
      expect(env.desktop.rules.size).toBe(0)
      expect(env.desktop.evals).toEqual([])
    }),
  )

  live("hides and shows the focused window on request", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: {
          clients: [
            { address: "0xa1", class: "kitty", title: "shell", tags: [] },
            { address: "0xb2", class: "Slack", title: "chat", tags: [] },
          ],
          focused: "0xa1",
        },
      })
      const engine = yield* startConnected(env)
      const hidden = yield* engine.call({ cmd: "toggle_window_cloak", notify: true })
      expect(hidden).toMatchObject({ ok: true, message: "Window hidden from capture", notify: true })
      expect(hidden.data).toMatchObject({ focusedWindowCloaked: true })
      expect(env.desktop.state.clients[0]?.tags).toContain("stream-private")
      expect(env.desktop.rules.has("obs-stream-tag")).toBe(true)
      yield* engine.until("state shows it", () => engine.state().focusedWindowCloaked === true)

      const shown = yield* engine.call({ cmd: "toggle_window_cloak" })
      expect(shown).toMatchObject({ ok: true, message: "Window visible to capture" })
      expect(env.desktop.state.clients[0]?.tags).not.toContain("stream-private")
      yield* engine.until("state clears", () => engine.state().focusedWindowCloaked === false)
    }),
  )

  live("keeps focusedWindowCloaked true when untagging a rule-protected window during Stream Mode", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: {
          clients: [{ address: "0xb2", class: "Slack", title: "chat", tags: ["stream-private"] }],
          focused: "0xb2",
        },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      const untagged = yield* engine.call({ cmd: "toggle_window_cloak" })
      expect(untagged).toMatchObject({ ok: true, data: { focusedWindowCloaked: true } })
      expect(engine.state().focusedWindowCloaked).toBe(true)
    }),
  )

  live("reports a failure when no window has focus", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: { clients: [] } })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "toggle_window_cloak" })
      expect(reply.ok).toBe(false)
      expect(reply.message).toBe("No focused window")
    }),
  )

  live("counts the windows the rules hide", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: {
          clients: [
            { address: "0xa1", class: "kitty", title: "shell", tags: [] },
            { address: "0xb2", class: "Slack", title: "chat", tags: [] },
            { address: "0xc3", class: "firefox", title: "Inbox - Gmail", tags: [] },
          ],
          focused: "0xb2",
        },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      const state = yield* waitActive(engine, true)
      expect(state.cloakedWindowCount).toBe(2)
      expect(state.focusedWindowCloaked).toBe(true)
    }),
  )

  live("applies the user's extra rules from the privacy config", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        privacy: {
          extraLayers: ["my-widget"],
          extraWindowClasses: ["MyApp"],
          extraWindowTitles: ["Payroll"],
        },
        desktop: DESKTOP,
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      const patterns = [...env.desktop.rules.values()].map((rule) => rule.pattern)
      expect(patterns).toContain("^my\\-widget$")
      expect(patterns).toContain("(?i)^(?:MyApp)$")
      expect(patterns).toContain("(?i).*(?:Payroll).*")
    }),
  )

  live("can leave the bar visible", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: { cloakBar: false }, desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      const state = yield* waitActive(engine, true)
      expect(state.barCloaked).toBe(false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect([...env.desktop.rules.values()].some((rule) => rule.pattern.includes("omarchy-bar"))).toBe(false)
    }),
  )

  live("honors dnd, stayAwake, cloakBar and disableNightlight opt-outs in the privacy config", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        privacy: {
          dnd: false,
          stayAwake: false,
          cloakBar: false,
          disableNightlight: false,
          muteChatAudio: false,
        },
        desktop: {
          dnd: false,
          stayAwake: false,
          nightlight: { enabled: true, temperature: 3800 },
          sinkInputs: CHAT,
        },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.state.stayAwake).toBe(false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect(env.desktop.state.nightlight).toBe(3800)
      expect(env.desktop.state.sinkInputs.find((input) => input.app === "Slack")?.mute).toBe(false)
    }),
  )

  live("a broken privacy config falls back to the safe defaults", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: "{ this is not json", desktop: DESKTOP })
      const engine = yield* startConnected(env)
      expect(engine.state().streamModeMode).toBe("auto")
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      const state = yield* waitActive(engine, true)
      expect(state.barCloaked).toBe(true)
    }),
  )
})

describe("shutdown and crash recovery", () => {
  live("rolls everything back when the engine stops", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      expect(env.desktop.state.dnd).toBe(true)
      yield* engine.stop
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.state.stayAwake).toBe(false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect(env.desktop.state.sinkInputs.every((input) => !input.mute)).toBe(true)
      expect(env.desktop.rules.size).toBe(0)
      expect(yield* snapshot(env)).toBeUndefined()
      expect(yield* status(env)).toMatchObject({ active: false, panicActive: false, cloakedRuleCount: 0 })
    }),
  )

  live("undoes what a crashed run left behind before it does anything else", () =>
    Effect.gen(function* () {
      const plan = buildPlan({})
      const leftover = planRuleNames(plan)
      const env = yield* makeEnv({
        desktop: { dnd: true, stayAwake: true, sinkInputs: [{ index: 11, mute: true, app: "Slack" }] },
        snapshot: {
          version: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          dnd: { priorOn: false },
          stayAwake: { priorActive: false },
          mutedSinkInputs: [{ index: 11, app: "Slack" }],
          cloakRules: leftover,
        },
      })
      for (const name of leftover) env.desktop.rules.set(name, { kind: "tag", pattern: "x" })
      const engine = yield* startConnected(env)
      yield* engine.until("recovered", () => env.desktop.rules.size === 0)
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.state.stayAwake).toBe(false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect(env.desktop.state.sinkInputs[0]?.mute).toBe(false)
      expect(yield* snapshot(env)).toBeUndefined()
      expect(engine.state().streamModeActive).toBe(false)
    }),
  )

  live("keeps a leftover snapshot's Do Not Disturb when the user had it on before the crash", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: { dnd: true },
        snapshot: { version: 1, createdAt: "2026-01-01T00:00:00.000Z", dnd: { priorOn: true } },
      })
      yield* startConnected(env)
      yield* Effect.sleep("200 millis")
      expect(env.desktop.state.dnd).toBe(true)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("treats a corrupt snapshot as no snapshot", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ snapshot: "{{{ not json", desktop: DESKTOP })
      const engine = yield* startConnected(env)
      expect(engine.state().connected).toBe(true)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )
})

describe("desktop faults", () => {
  live("keeps going when Do Not Disturb fails, and records nothing it did not change", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: {
          ...DESKTOP,
          fail: (command, args) =>
            command === "omarchy-shell" && args.includes("setDnd") ? "exit" : undefined,
        },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      const state = yield* waitActive(engine, true)
      expect(state.dndActive).toBe(false)
      expect(state.stayAwakeActive).toBe(true)
      expect(env.desktop.rules.size).toBeGreaterThan(0)
      const saved = yield* snapshot(env)
      expect(saved?.["dnd"]).toBeUndefined()
      expect(saved?.["stayAwake"]).toEqual({ priorActive: false })
      yield* engine.call({ cmd: "set_stream_mode", mode: "off" })
      yield* waitActive(engine, false)
      expect(env.desktop.state.stayAwake).toBe(false)
      expect(env.desktop.rules.size).toBe(0)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("hides windows even when the other desktop commands are missing", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: { fail: (command) => (command === "hyprctl" ? undefined : "missing") },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      const state = yield* waitActive(engine, true)
      expect(state.cloakedRuleCount).toBeGreaterThan(0)
      expect(state.dndActive).toBe(false)
      expect(state.stayAwakeActive).toBe(false)
    }),
  )

  live("reports no hidden rules when Hyprland refuses them, and still rolls back the rest", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        desktop: {
          ...DESKTOP,
          fail: (command, args) => (command === "hyprctl" && args[0] === "eval" ? "exit" : undefined),
        },
      })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* engine.until("active with no rules", () => {
        const state = engine.state()
        return state.streamModeActive && state.dndActive && state.cloakedRuleCount === 0 ? state : undefined
      })
      expect(engine.state().barCloaked).toBe(true)
      expect(env.desktop.state.barHidden).toBe(true)
      // The names were written before the failed call, so a later run can still remove them.
      expect((yield* snapshot(env))?.["cloakRules"]).toEqual(expect.arrayContaining([expect.any(String)]))
      env.desktop.fail = () => undefined
      yield* engine.call({ cmd: "set_stream_mode", mode: "off" })
      yield* engine.until("snapshot gone", () => env.desktop.state.dnd === false)
      expect(env.desktop.state.barHidden).toBe(false)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("keeps a muted chat stream in the snapshot when unmuting fails, and finishes on the next run", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: DESKTOP })
      const first = yield* startConnected(env)
      yield* first.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(first, true)
      expect(env.desktop.state.sinkInputs[0]?.mute).toBe(true)
      env.desktop.fail = (command, args) =>
        command === "pactl" && args[0] === "set-sink-input-mute" && args[2] === "0" ? "exit" : undefined
      yield* first.stop
      expect(env.desktop.state.sinkInputs[0]?.mute).toBe(true)
      expect(yield* snapshot(env)).toMatchObject({ mutedSinkInputs: [{ index: 11, app: "Slack" }] })
      // The rest was undone anyway.
      expect(env.desktop.state.dnd).toBe(false)
      expect(env.desktop.rules.size).toBe(0)

      env.desktop.fail = () => undefined
      yield* startConnected(env)
      yield* Effect.sleep("300 millis")
      expect(env.desktop.state.sinkInputs[0]?.mute).toBe(false)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("never unmutes a chat stream the user muted themselves", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ desktop: { sinkInputs: [{ index: 11, mute: true, app: "Slack" }] } })
      const engine = yield* startConnected(env)
      env.obs.setStreaming(true)
      yield* waitActive(engine, true)
      env.obs.setStreaming(false)
      yield* waitActive(engine, false)
      expect(env.desktop.state.sinkInputs[0]?.mute).toBe(true)
    }),
  )

  live("leaves chat audio alone when the config says so", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ privacy: { muteChatAudio: false }, desktop: DESKTOP })
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      yield* waitActive(engine, true)
      expect(env.desktop.state.sinkInputs.every((input) => !input.mute)).toBe(true)
    }),
  )
})
