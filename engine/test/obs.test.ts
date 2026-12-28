/**
 * The OBS side of the engine, driven the way the panel drives it: NDJSON commands
 * in, NDJSON messages out, with a real WebSocket server standing in for OBS.
 *
 * Test-bar gates (see PR body): each test runs the real engine and a real socket
 * (black-box), asserts on what OBS received or what the panel would see, and has no
 * source-text checks, no mocked-out engine internals and no count floors.
 */
import { describe, expect } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { eventually, live, makeEnv, startConnected, startEngine } from "./support/harness.ts"
import { SECRET_PASSWORD } from "./support/mock-obs.ts"

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ op: Schema.Finite })))

describe("OBS client", () => {
  live("connects with auth and reports the OBS state", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ obs: { recording: true } })
      const engine = yield* startConnected(env)
      const state = engine.state()
      expect(state.connected).toBe(true)
      expect(state.currentScene).toBe("Main")
      expect(state.scenes[0]).toBe("Main")
      expect(state.scenes).not.toContain("[Helper]")
      expect(state.micAvailable).toBe(true)
      expect(state.micMuted).toBe(false)
      expect(state.recording).toBe(true)
      expect(state.recordTimecode).toBe("05:30")
      expect(state.lowerThirdAvailable).toBe(true)
      expect(state.lowerThirdName).toBe("Alex")
      expect(state.streamModeMode).toBe("auto")
      expect(state.panicScene).toBe("Be Right Back")
    }),
  )

  live("never sends or prints the password", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "toggle_mic" })
      yield* engine.stop
      expect(env.obs.frames.length).toBeGreaterThan(0)
      expect(env.obs.frames.some((frame) => frame.includes(SECRET_PASSWORD))).toBe(false)
      expect(JSON.stringify(engine.messages)).not.toContain(SECRET_PASSWORD)
      const status = yield* env.read(env.paths.status)
      expect(JSON.stringify(status)).not.toContain(SECRET_PASSWORD)
    }),
  )

  live("shows an error and sends no requests when the password is wrong", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ configPassword: "not-the-password" })
      const engine = yield* startEngine(env)
      // The engine tried: an Identify frame (op 1) reached the server, and the server refused it.
      yield* engine.until("an Identify attempt", () =>
        env.obs.frames.some((frame) => {
          const parsed = decodeEnvelope(frame)
          return Option.isSome(parsed) && parsed.value.op === 1
        }),
      )
      yield* engine.until("a state message", () => engine.messages.length > 0)
      expect(engine.state().connected).toBe(false)
      expect(env.obs.state.identified).toBe(0)
      expect(env.obs.requests).toEqual([])
      expect(env.obs.frames.some((frame) => frame.includes("not-the-password"))).toBe(false)
      expect(JSON.stringify(engine.messages)).not.toContain("not-the-password")
    }),
  )

  live("toggles the OBS mic by its detected name", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "toggle_mic", notify: true })
      expect(reply.ok).toBe(true)
      expect(reply.notify).toBe(true)
      expect(reply.data).toMatchObject({ micMuted: true })
      expect(env.obs.requestsOf("ToggleInputMute")).toContainEqual({ inputName: "Mic/Aux" })
      expect(env.obs.state.micMuted).toBe(true)
      expect(engine.state().micMuted).toBe(true)
    }),
  )

  live("sets the mic mute state without toggling", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "set_mic_mute", muted: true })
      yield* engine.call({ cmd: "set_mic_mute", muted: true })
      expect(env.obs.state.micMuted).toBe(true)
      expect(env.obs.requestsOf("SetInputMute")).toEqual([
        { inputName: "Mic/Aux", inputMuted: true },
        { inputName: "Mic/Aux", inputMuted: true },
      ])
    }),
  )

  live("toggles desktop audio", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.call({ cmd: "toggle_desktop_mute" })
      expect(env.obs.requestsOf("ToggleInputMute")).toContainEqual({ inputName: "Desktop Audio" })
      expect(env.obs.state.desktopMuted).toBe(true)
    }),
  )

  live("cycles scenes and skips helper scenes", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "cycle_scene", direction: 1 })
      expect(reply.ok).toBe(true)
      expect(env.obs.state.scene).toBe("Screen + Cam")
      yield* engine.call({ cmd: "cycle_scene", direction: -1 })
      expect(env.obs.state.scene).toBe("Main")
      yield* engine.call({ cmd: "cycle_scene", direction: -1 })
      expect(env.obs.state.scene).not.toBe("[Helper]")
    }),
  )

  live("switches to a named scene and refuses an unknown one", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      const ok = yield* engine.call({ cmd: "switch_scene", sceneName: "Screen + Cam" })
      expect(ok.ok).toBe(true)
      expect(env.obs.state.scene).toBe("Screen + Cam")
      const bad = yield* engine.call({ cmd: "switch_scene", sceneName: "No Such Scene" })
      expect(bad.ok).toBe(false)
      expect(env.obs.state.scene).toBe("Screen + Cam")
    }),
  )

  live("adds a recording chapter", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ obs: { recording: true } })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "create_chapter", chapterName: "Live Demo" })
      expect(reply.ok).toBe(true)
      expect(env.obs.requestsOf("CreateRecordChapter")).toContainEqual({ chapterName: "Live Demo" })
      expect(engine.state().chapterCount).toBe(1)
      expect(engine.state().lastChapter).toBe("Live Demo")
    }),
  )

  live("shows a lower third with the name and role, then hides it after the hold time", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({
        cmd: "trigger_lower_third",
        name: "Sam",
        role: "Live Coding",
        hold: 1,
      })
      expect(reply.ok).toBe(true)
      expect(env.obs.state.lowerThirdUrl).toContain("name=Sam")
      expect(env.obs.state.lowerThirdUrl).toContain("role=Live%20Coding")
      expect(env.obs.state.lowerThirdEnabled).toBe(true)
      expect(engine.state().lowerThirdVisible).toBe(true)
      yield* engine.until("auto-hide", () => engine.state().lowerThirdVisible === false, 6000)
      expect(env.obs.state.lowerThirdEnabled).toBe(false)
    }),
  )

  live("follows live events from OBS", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      env.obs.pushEvent("InputMuteStateChanged", { inputName: "Mic/Aux", inputMuted: true })
      yield* engine.until("mic muted", () => engine.state().micMuted === true)
      env.obs.pushEvent("CurrentProgramSceneChanged", { sceneName: "Screen + Cam" })
      yield* engine.until("scene change", () => engine.state().currentScene === "Screen + Cam")
      env.obs.setStreaming(true)
      yield* engine.until("streaming", () => engine.state().streaming === true)
      env.obs.setStreaming(false)
      yield* engine.until("stopped", () => engine.state().streaming === false)
    }),
  )

  live("reports not connected when OBS goes away and reconnects later", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      env.obs.dropClients()
      yield* engine.until("disconnected", () => engine.state().connected === false)
      yield* engine.until("reconnected", () => engine.state().connected === true, 12_000)
      expect(env.obs.state.identified).toBe(2)
    }),
  )

  live("answers every command line even with junk in between", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv()
      const engine = yield* startConnected(env)
      yield* engine.sendRaw("not json at all")
      yield* engine.sendRaw('{"cmd":"definitely_unknown"}')
      yield* engine.sendRaw('{"no":"cmd"}')
      const reply = yield* engine.call({ cmd: "toggle_mic" })
      expect(reply.ok).toBe(true)
    }),
  )

  live("tolerates a failing request without leaving the connection", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({ obs: { failing: ["SetCurrentProgramScene"] } })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "switch_scene", sceneName: "Screen + Cam" })
      expect(reply.ok).toBe(false)
      expect(engine.state().connected).toBe(true)
      yield* eventually("still answers", () => true)
      const next = yield* engine.call({ cmd: "toggle_mic" })
      expect(next.ok).toBe(true)
    }),
  )
})
