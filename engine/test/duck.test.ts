/**
 * Hex dictation audio ducking end to end: real engine, real WebSocket mock OBS
 * server, real crash-recovery file on disk, and real `Hex.layer` line parsing.
 *
 * Test-bar gates (see PR body): black-box (wire protocol, OBS state, recovery
 * file and real child process), covers real failure/reconnect/override paths.
 */
import { NodeServices } from "@effect/platform-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Option, Result, Schema, Stream } from "effect"
import { Shell } from "../src/shell.ts"
import { live, makeEnv, startConnected, type TestEnv } from "./support/harness.ts"

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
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

const closeTo = (actual: number, expected: number) => Math.abs(actual - expected) <= 1e-4

const startDictation = (env: TestEnv) => {
  env.desktop.hex.emit({ kind: "dictation", phase: "started", text: "" })
  env.desktop.hex.emit({ kind: "state", state: "dictating", device: "Default Audio Device" })
  env.desktop.hex.emit({ kind: "state", state: "dictating", device: "Default Audio Device" })
}

const finishDictation = (env: TestEnv, phase = "transcribing") => {
  env.desktop.hex.emit({ kind: "dictation", phase, text: "" })
  env.desktop.hex.emit({ kind: "state", state: phase === "cancelled" ? "listening" : "transcribing" })
  env.desktop.hex.emit({ kind: "state", state: "listening", device: "Default Audio Device" })
}

describe("Hex dictation audio ducking", () => {
  live("ducks desktop audio to Hex's recording_duck_volume and restores prior volume without unmuting", () =>
    Effect.gen(function* () {
      const prior = Math.fround(0.3162277638912201) // -10 dB
      const expectedDucked = Math.fround(prior * 0.2)
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: prior, desktopMuted: true },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("desktop ducked", () => closeTo(env.obs.state.desktopVolumeMul, expectedDucked))
      expect(env.obs.state.desktopMuted).toBe(true)
      expect(env.obs.requestsOf("SetInputMute")).toEqual([])
      expect(env.obs.requestsOf("SetInputVolume")).toHaveLength(1)
      expect(yield* env.mode(env.paths.snapshot)).toBe(0o600)
      expect(yield* snapshot(env)).toMatchObject({
        desktopDuck: {
          inputName: "Desktop Audio",
          priorVolumeMul: prior,
          duckedVolumeMul: prior * 0.2,
        },
      })

      finishDictation(env)
      yield* engine.until("desktop restored", () => closeTo(env.obs.state.desktopVolumeMul, prior))
      yield* engine.until("snapshot cleared", () => env.obs.requestsOf("SetInputVolume").length === 2)
      expect(env.obs.state.desktopMuted).toBe(true)
      expect(env.obs.requestsOf("SetInputMute")).toEqual([])
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("restores volume after a cancelled dictation", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 0.8 },
        desktop: { hex: { installed: true, duckVolume: 0.25 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.2", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      finishDictation(env, "cancelled")
      yield* engine.until("restored to 0.8", () => closeTo(env.obs.state.desktopVolumeMul, 0.8))
    }),
  )

  live("ignores earlier dictation completion phases arriving while a new dictation is recording", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.2", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))
      expect(env.obs.requestsOf("SetInputVolume")).toHaveLength(1)

      // Earlier dictation finishes transcribing (or Paste Last fires) while this capture is still active.
      env.desktop.hex.emit({ kind: "dictation", phase: "pasted", text: "" })
      env.desktop.hex.emit({ kind: "dictation", phase: "repasted", text: "" })
      env.desktop.hex.emit({ kind: "state", state: "dictating", device: "Default Audio Device" })
      yield* Effect.sleep("150 millis")
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.2)).toBe(true)
      expect(env.obs.requestsOf("SetInputVolume")).toHaveLength(1)

      finishDictation(env)
      yield* engine.until("restored to 1.0", () => closeTo(env.obs.state.desktopVolumeMul, 1.0))
      expect(env.obs.requestsOf("SetInputVolume")).toHaveLength(2)
    }),
  )

  live("falls back to 0.2 when Hex is not running for settings reads", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, running: false, duckVolume: 0.5 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked with 0.2 fallback", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      finishDictation(env)
      yield* engine.until("restored to 1.0", () => closeTo(env.obs.state.desktopVolumeMul, 1.0))
    }),
  )

  live("ducks a custom --desktop-input and respects privacy config overrides", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopName: "System Sound", desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
        privacy: { duckVolume: 0.4 },
      })
      const engine = yield* startConnected(env, { desktopInput: "System Sound" })
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.4", () => closeTo(env.obs.state.desktopVolumeMul, 0.4))
      expect(env.obs.requestsOf("SetInputVolume")[0]).toMatchObject({ inputName: "System Sound" })

      finishDictation(env)
      yield* engine.until("restored to 1.0", () => closeTo(env.obs.state.desktopVolumeMul, 1.0))
    }),
  )

  live("turns ducking off when privacy config sets duckOnDictation to false", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 0.9 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
        privacy: { duckOnDictation: false },
      })
      yield* startConnected(env)
      yield* Effect.sleep("200 millis")
      expect(env.desktop.hex.followStarts()).toBe(0)
      expect(env.obs.requestsOf("SetInputVolume")).toEqual([])
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.9)).toBe(true)
    }),
  )

  live("stays quietly off when Hex is not installed and attaches later when logs appear", () =>
    Effect.gen(function* () {
      // Hex absent: no OBS volume requests, engine keeps serving normal commands.
      const absent = yield* makeEnv({ obs: { desktopVolumeMul: 0.7 } })
      const engineA = yield* startConnected(absent)
      const reply = yield* engineA.call({ cmd: "toggle_mic" })
      expect(reply.ok).toBe(true)
      expect(absent.obs.requestsOf("GetInputVolume")).toEqual([])
      expect(absent.obs.requestsOf("SetInputVolume")).toEqual([])

      // Hex installed before live.ndjson exists: retries cleanly until logs appear.
      const delayed = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, logsMissing: true, duckVolume: 0.2 } },
      })
      const engineB = yield* startConnected(delayed)
      yield* engineB.until("first follow attempt", () => delayed.desktop.hex.followStarts() >= 1)
      delayed.desktop.hex.logsMissing = false
      const before = delayed.desktop.hex.followStarts()
      yield* engineB.until("re-attached once logs exist", () => delayed.desktop.hex.followStarts() > before)
      startDictation(delayed)
      yield* engineB.until("ducked after logs appeared", () =>
        closeTo(delayed.obs.state.desktopVolumeMul, 0.2),
      )
      finishDictation(delayed)
      yield* engineB.until("restored", () => closeTo(delayed.obs.state.desktopVolumeMul, 1.0))
    }),
  )

  live("respects a user volume change made during a duck", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.2", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      // User manually drags the OBS Desktop Audio fader while Hex is still dictating.
      env.obs.setDesktopVolume(0.65)
      yield* engine.until(
        "recovery snapshot cleared after override",
        () => env.obs.state.desktopVolumeMul > 0.6,
      )
      // Wait for clearRecovery to remove the snapshot.
      yield* Effect.gen(function* () {
        for (let attempt = 0; attempt < 50; attempt++) {
          if ((yield* snapshot(env)) === undefined) return
          yield* Effect.sleep("20 millis")
        }
      })
      expect(yield* snapshot(env)).toBeUndefined()

      // Ending dictation must NOT overwrite the user's new 0.65 volume.
      finishDictation(env)
      yield* Effect.sleep("200 millis")
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.65)).toBe(true)

      // Next dictation ducks from the user's new 0.65 baseline and restores to 0.65.
      startDictation(env)
      yield* engine.until("next duck from 0.65", () => closeTo(env.obs.state.desktopVolumeMul, 0.65 * 0.2))
      finishDictation(env)
      yield* engine.until("restored to 0.65", () => closeTo(env.obs.state.desktopVolumeMul, 0.65))
    }),
  )

  live("re-applies duck when OBS reconnects mid-duck with reset volume, then restores afterward", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.2", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      // Simulate OBS restarting mid-duck and reloading its scene at the un-ducked 1.0 volume.
      env.obs.dropClients()
      yield* engine.until("OBS disconnected", () => engine.state().connected === false)
      env.obs.state.desktopVolumeMul = 1.0

      yield* engine.until("OBS reconnected", () => engine.state().connected === true, 12_000)
      yield* engine.until("duck re-applied after reconnect", () =>
        closeTo(env.obs.state.desktopVolumeMul, 0.2),
      )

      finishDictation(env)
      yield* engine.until("restored to 1.0", () => closeTo(env.obs.state.desktopVolumeMul, 1.0))
    }),
  )

  live("restores volume after OBS reconnects when dictation ended while disconnected", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 0.9 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked", () => closeTo(env.obs.state.desktopVolumeMul, 0.18))

      env.obs.dropClients()
      yield* engine.until("OBS disconnected", () => engine.state().connected === false)

      // Dictation ends while OBS is away: snapshot stays persisted so restore runs on reconnect.
      finishDictation(env)
      yield* Effect.sleep("150 millis")
      expect(yield* snapshot(env)).toMatchObject({ desktopDuck: { inputName: "Desktop Audio" } })

      yield* engine.until("OBS reconnected", () => engine.state().connected === true, 12_000)
      yield* engine.until("restored after reconnect", () => closeTo(env.obs.state.desktopVolumeMul, 0.9))
      yield* engine.until("snapshot removed", () => env.obs.requestsOf("SetInputVolume").length === 2)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("does not overwrite a user volume change made while OBS was disconnected mid-duck", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      env.obs.dropClients()
      yield* engine.until("OBS disconnected", () => engine.state().connected === false)
      // User changes volume in OBS while disconnected, and Hex is still dictating.
      env.obs.state.desktopVolumeMul = 0.72
      yield* engine.until("OBS reconnected", () => engine.state().connected === true, 12_000)
      yield* Effect.gen(function* () {
        for (let attempt = 0; attempt < 50; attempt++) {
          if ((yield* snapshot(env)) === undefined) return
          yield* Effect.sleep("20 millis")
        }
      })
      expect(yield* snapshot(env)).toBeUndefined()
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.72)).toBe(true)

      finishDictation(env)
      yield* Effect.sleep("150 millis")
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.72)).toBe(true)
    }),
  )

  live("restores desktop audio on clean shutdown mid-duck", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 0.8 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked to 0.16", () => closeTo(env.obs.state.desktopVolumeMul, 0.16))

      yield* engine.stop
      expect(closeTo(env.obs.state.desktopVolumeMul, 0.8)).toBe(true)
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )

  live("recovers a crashed engine's duck on startup without overwriting a user volume change", () =>
    Effect.gen(function* () {
      // Crash recovery when OBS is still stuck at the ducked volume.
      const stuck = yield* makeEnv({
        obs: { desktopVolumeMul: 0.16 },
        snapshot: {
          version: 1,
          createdAt: "2026-12-14T00:00:00.000Z",
          desktopDuck: {
            inputName: "Desktop Audio",
            priorVolumeMul: 0.8,
            duckedVolumeMul: 0.16,
          },
        },
      })
      const engineA = yield* startConnected(stuck)
      yield* engineA.until("recovered volume to 0.8", () => closeTo(stuck.obs.state.desktopVolumeMul, 0.8))
      expect(yield* snapshot(stuck)).toBeUndefined()
      // Recovery of desktopDuck alone must not touch Hyprland or desktop hygiene.
      expect(stuck.desktop.calls.some((call) => call.startsWith("hyprctl"))).toBe(false)

      // Crash recovery when the user already changed OBS volume while the engine was down.
      const changed = yield* makeEnv({
        obs: { desktopVolumeMul: 0.55 },
        snapshot: {
          version: 1,
          createdAt: "2026-12-14T00:00:00.000Z",
          desktopDuck: {
            inputName: "Desktop Audio",
            priorVolumeMul: 0.8,
            duckedVolumeMul: 0.16,
          },
        },
      })
      const engineB = yield* startConnected(changed)
      yield* engineB.until(
        "checked current volume",
        () => changed.obs.requestsOf("GetInputVolume").length >= 1,
      )
      yield* Effect.sleep("150 millis")
      expect(closeTo(changed.obs.state.desktopVolumeMul, 0.55)).toBe(true)
      expect(changed.obs.requestsOf("SetInputVolume")).toEqual([])
      expect(yield* snapshot(changed)).toBeUndefined()
    }),
  )

  live("restores desktop audio if hex logs exits unexpectedly mid-dictation", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0 },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      startDictation(env)
      yield* engine.until("ducked", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))

      env.desktop.hex.closeFollow()
      yield* engine.until("restored after hex logs exit", () => closeTo(env.obs.state.desktopVolumeMul, 1.0))
      yield* engine.until("re-attached hex logs", () => env.desktop.hex.followStarts() >= 2)
    }),
  )

  live("preserves recovery and restores volume when OBS drops the socket after applying SetInputVolume", () =>
    Effect.gen(function* () {
      const env = yield* makeEnv({
        obs: { desktopVolumeMul: 1.0, dropAfterRequest: ["SetInputVolume"] },
        desktop: { hex: { installed: true, duckVolume: 0.2 } },
      })
      const engine = yield* startConnected(env)
      yield* engine.until("hex logs attached", () => env.desktop.hex.followStarts() === 1)

      // OBS applies SetInputVolume (1.0 -> 0.2) then closes the socket before sending the op=7 reply.
      startDictation(env)
      yield* engine.until("duck applied before drop", () => closeTo(env.obs.state.desktopVolumeMul, 0.2))
      yield* engine.until("OBS disconnected", () => engine.state().connected === false)
      // Recovery snapshot must still be preserved across the uncertain transport failure.
      expect(yield* snapshot(env)).toMatchObject({
        desktopDuck: { inputName: "Desktop Audio", priorVolumeMul: 1.0, duckedVolumeMul: 0.2 },
      })

      finishDictation(env)
      yield* engine.until("OBS reconnected", () => engine.state().connected === true, 12_000)
      yield* engine.until("restored to 1.0 after reconnect", () =>
        closeTo(env.obs.state.desktopVolumeMul, 1.0),
      )
      expect(yield* snapshot(env)).toBeUndefined()
    }),
  )
})

describe("Shell.spawnLines + Hex.layer real child process", () => {
  it.live("fails cleanly on missing binary and streams lines from a real subprocess", () =>
    Effect.gen(function* () {
      const shell = yield* Shell
      const fs = yield* FileSystem.FileSystem

      const missing = yield* shell
        .spawnLines("definitely-not-an-installed-binary-obs-stream", ["--help"])
        .pipe(Stream.runCollect, Effect.result)
      expect(Result.isFailure(missing)).toBe(true)

      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "obs-stream-hex-proc-" }).pipe(Effect.orDie)
      const script = `${dir}/fake-hex.sh`
      yield* fs
        .writeFileString(
          script,
          [
            "#!/usr/bin/env bash",
            'echo \'{"kind":"dictation","phase":"started"}\'',
            'echo \'{"kind":"state","state":"dictating"}\'',
            'echo \'{"kind":"state","state":"listening"}\'',
          ].join("\n") + "\n",
          { mode: 0o755 },
        )
        .pipe(Effect.orDie)
      yield* fs.chmod(script, 0o755).pipe(Effect.orDie)

      const lines = yield* shell.spawnLines(script, []).pipe(Stream.runCollect, Effect.orDie)
      expect(lines).toEqual([
        '{"kind":"dictation","phase":"started"}',
        '{"kind":"state","state":"dictating"}',
        '{"kind":"state","state":"listening"}',
      ])
    }).pipe(Effect.scoped, Effect.provide(Shell.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  )
})
