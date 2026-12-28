/**
 * Port of `tests/test_bridge.py`: exercises the bundled `bin/obs-bridge.mjs`
 * subprocess offline from `cwd=/` against a real local WebSocket mock OBS
 * server, plus a behavioral check on `Store.js` markup sanitization.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { mockObs, SECRET_PASSWORD } from "../engine/test/support/mock-obs.ts"

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..")
const BRIDGE_BIN = join(ROOT, "bin", "obs-bridge.mjs")
const STORE_JS = join(ROOT, "Store.js")

class BridgeTestError extends Schema.TaggedError<BridgeTestError, { readonly brand: unique symbol }>()(
  "BridgeTestError",
  { message: Schema.String },
) {}

const OutboundLine = Schema.Struct({
  type: Schema.String,
  state: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  action: Schema.optionalKey(Schema.String),
  ok: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(Schema.String),
  notify: Schema.optionalKey(Schema.Boolean),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
type OutboundLine = typeof OutboundLine.Type
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(OutboundLine))
const decodeJsonRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

interface BridgeHarness {
  readonly proc: ChildProcessWithoutNullStreams
  readonly messages: Array<OutboundLine>
  readonly send: (cmd: Record<string, unknown>) => Effect.Effect<void>
  readonly waitFor: (
    label: string,
    predicate: (msg: OutboundLine) => boolean,
    startIndex?: number,
    timeoutMs?: number,
  ) => Effect.Effect<OutboundLine, BridgeTestError>
  readonly stop: Effect.Effect<void>
}

const acquireBridge = (configPath: string) =>
  Effect.acquireRelease(
    Effect.sync((): BridgeHarness => {
      const proc = spawn(BRIDGE_BIN, ["--watch"], {
        cwd: "/",
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: "/nonexistent",
          OBS_WS_CONFIG: configPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      })
      const messages: Array<OutboundLine> = []
      let stderrBuf = ""
      const rl = createInterface({ input: proc.stdout })
      rl.on("line", (line) => {
        expect(line).not.toContain(SECRET_PASSWORD)
        const decoded = decodeLine(line)
        if (Option.isSome(decoded)) messages.push(decoded.value)
      })
      proc.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8")
      })

      const waitFor = (
        label: string,
        predicate: (msg: OutboundLine) => boolean,
        startIndex = 0,
        timeoutMs = 5000,
      ): Effect.Effect<OutboundLine, BridgeTestError> =>
        Effect.gen(function* () {
          const deadline = Date.now() + timeoutMs
          for (;;) {
            for (let i = startIndex; i < messages.length; i++) {
              const existing = messages[i]
              if (existing !== undefined && predicate(existing)) return existing
            }
            if (Date.now() > deadline) {
              return yield* new BridgeTestError({
                message: `Timed out waiting for ${label} (stderr: ${stderrBuf})`,
              })
            }
            yield* Effect.sleep("20 millis")
          }
        })

      const stop = Effect.callback<void>((resume) => {
        const finish = () => {
          rl.close()
          expect(stderrBuf).not.toContain(SECRET_PASSWORD)
          resume(Effect.void)
        }
        proc.stdin.end()
        proc.kill("SIGTERM")
        if (proc.exitCode !== null) {
          finish()
          return
        }
        proc.once("exit", finish)
      })

      return {
        proc,
        messages,
        send: (cmd) =>
          Effect.sync(() => {
            proc.stdin.write(`${JSON.stringify(cmd)}\n`)
          }),
        waitFor,
        stop,
      }
    }),
    (bridge) => bridge.stop,
  )

describe("bin/obs-bridge.mjs parity (port of tests/test_bridge.py)", () => {
  it.live(
    "connects with auth, handles commands, pushes events, auto-hides lower third, and leaks no password",
    () =>
      Effect.gen(function* () {
        const srv = yield* mockObs({ micName: "Mic/Aux", recording: true })
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "obs-bridge-cfg-"))),
          (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
        )
        const cfgPath = join(dir, "config.json")
        writeFileSync(
          cfgPath,
          JSON.stringify({
            server_enabled: true,
            server_port: srv.port,
            server_password: SECRET_PASSWORD,
            auth_required: true,
          }),
        )
        const bridge = yield* acquireBridge(cfgPath)

        const initMsg = yield* bridge.waitFor(
          "connected state",
          (m) => m.type === "state" && m.state?.["connected"] === true,
        )
        const initState = initMsg.state
        expect(initState?.["connected"]).toBe(true)
        expect(initState?.["currentScene"]).toBe("Main")
        expect(initState?.["scenes"]).not.toContain("[Helper]")
        expect((initState?.["scenes"] as ReadonlyArray<string> | undefined)?.[0]).toBe("Main")
        expect(initState?.["micAvailable"]).toBe(true)
        expect(initState?.["micMuted"]).toBe(false)
        expect(initState?.["recording"]).toBe(true)
        expect(initState?.["recordTimecode"]).toBe("05:30")
        expect(initState?.["lowerThirdAvailable"]).toBe(true)
        expect(initState?.["lowerThirdName"]).toBe("Alex")
        expect(initState?.["streamModeActive"]).toBeUndefined()
        expect(initState?.["streamModeMode"]).toBeUndefined()

        // 1. OBS-only mic mute toggle (auto-detected Mic/Aux) — next state MUST reflect toggle (no duplicate startup state)
        const mark1 = bridge.messages.length
        yield* bridge.send({ cmd: "toggle_mic", notify: true })
        const st1 = yield* bridge.waitFor("mic muted state", (m) => m.type === "state", mark1)
        const act1 = yield* bridge.waitFor(
          "toggle_mic action",
          (m) => m.type === "action" && m.action === "toggle_mic",
          mark1,
        )
        expect(st1.state?.["micMuted"]).toBe(true)
        expect(act1.ok).toBe(true)
        expect(act1.data?.["micMuted"]).toBe(true)
        expect(srv.requestsOf("ToggleInputMute")).toContainEqual({ inputName: "Mic/Aux" })

        // 2. Cycle scene
        const mark2 = bridge.messages.length
        yield* bridge.send({ cmd: "cycle_scene", direction: 1 })
        const st2 = yield* bridge.waitFor(
          "scene changed",
          (m) => m.type === "state" && m.state?.["currentScene"] === "Screen + Cam",
          mark2,
        )
        const act2 = yield* bridge.waitFor(
          "cycle_scene action",
          (m) => m.type === "action" && m.action === "cycle_scene",
          mark2,
        )
        expect(st2.state?.["currentScene"]).toBe("Screen + Cam")
        expect(act2.ok).toBe(true)

        // 3. Chapter marker
        const mark3 = bridge.messages.length
        yield* bridge.send({ cmd: "create_chapter", chapterName: "Live Demo" })
        const st3 = yield* bridge.waitFor(
          "chapter state",
          (m) => m.type === "state" && m.state?.["chapterCount"] === 1,
          mark3,
        )
        const act3 = yield* bridge.waitFor(
          "create_chapter action",
          (m) => m.type === "action" && m.action === "create_chapter",
          mark3,
        )
        expect(st3.state?.["lastChapter"]).toBe("Live Demo")
        expect(act3.ok).toBe(true)
        expect(srv.requestsOf("CreateRecordChapter")).toContainEqual({ chapterName: "Live Demo" })

        // 4. Lower third trigger with custom name/role + auto-hide
        const mark4 = bridge.messages.length
        yield* bridge.send({ cmd: "trigger_lower_third", name: "Sam", role: "Live Coding", hold: 1 })
        yield* bridge.waitFor(
          "lower third shown",
          (m) => m.type === "state" && m.state?.["lowerThirdVisible"] === true,
          mark4,
        )
        const act4 = yield* bridge.waitFor(
          "trigger_lower_third action",
          (m) => m.type === "action" && m.action === "trigger_lower_third",
          mark4,
        )
        expect(srv.state.lowerThirdUrl).toContain("name=Sam")
        expect(srv.state.lowerThirdUrl).toContain("role=Live%20Coding")
        expect(act4.ok).toBe(true)

        // 5. Live event push from OBS (InputMuteStateChanged)
        const mark5 = bridge.messages.length
        srv.pushEvent("InputMuteStateChanged", { inputName: "Mic/Aux", inputMuted: false })
        const st5 = yield* bridge.waitFor(
          "mic unmuted event",
          (m) => m.type === "state" && m.state?.["micMuted"] === false,
          mark5,
        )
        expect(st5.state?.["micMuted"]).toBe(false)

        // 6. Auto-hide after hold duration
        const hiddenMsg = yield* bridge.waitFor(
          "lower third auto-hide",
          (m) => m.type === "state" && m.state?.["lowerThirdVisible"] === false,
          mark4,
          6000,
        )
        expect(hiddenMsg.state?.["lowerThirdVisible"]).toBe(false)
        expect(srv.state.lowerThirdEnabled).toBe(false)
      }).pipe(Effect.scoped),
  )

  it.live("prints offline JSON snapshot with --status from cwd=/ without node_modules", () =>
    Effect.callback<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>(
      (resume) => {
        const proc = spawn(BRIDGE_BIN, ["--status"], {
          cwd: "/",
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            HOME: "/nonexistent",
            OBS_WS_CONFIG: "/nonexistent",
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        proc.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8")
        })
        proc.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8")
        })
        proc.once("exit", (code) => resume(Effect.succeed({ code, stdout, stderr })))
      },
    ).pipe(
      Effect.map(({ code, stdout, stderr }) => {
        expect(code).toBe(0)
        expect(stderr).toBe("")
        const decoded = decodeJsonRecord(stdout)
        expect(decoded["connected"]).toBe(false)
        expect(decoded["streamModeActive"]).toBeUndefined()
      }),
    ),
  )

  it.live("rejects invalid/conflicting/dangling flags and handles --help without executing stdin", () =>
    Effect.gen(function* () {
      const srv = yield* mockObs({ micName: "Mic/Aux" })
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "obs-bridge-cli-"))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const cfgPath = join(dir, "config.json")
      writeFileSync(
        cfgPath,
        JSON.stringify({
          server_enabled: true,
          server_port: srv.port,
          server_password: SECRET_PASSWORD,
          auth_required: true,
        }),
      )
      const runCli = (args: ReadonlyArray<string>) =>
        Effect.callback<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>(
          (resume) => {
            const proc = spawn(BRIDGE_BIN, args, {
              cwd: "/",
              env: {
                PATH: process.env["PATH"] ?? "/usr/bin:/bin",
                HOME: "/nonexistent",
                OBS_WS_CONFIG: cfgPath,
              },
              stdio: ["pipe", "pipe", "pipe"],
            })
            let stdout = ""
            let stderr = ""
            proc.stdout.on("data", (chunk: Buffer) => {
              stdout += chunk.toString("utf8")
            })
            proc.stderr.on("data", (chunk: Buffer) => {
              stderr += chunk.toString("utf8")
            })
            proc.stdin.end(`${JSON.stringify({ cmd: "toggle_mic" })}\n`)
            proc.once("exit", (code) => resume(Effect.succeed({ code, stdout, stderr })))
          },
        )

      const help = yield* runCli(["--help"])
      expect(help.code).toBe(0)
      expect(help.stdout).toContain("usage:")

      const conflict = yield* runCli(["--status", "--watch"])
      expect(conflict.code).toBe(2)
      expect(conflict.stderr).toContain("usage:")

      const dangling = yield* runCli(["--watch", "--mic-input"])
      expect(dangling.code).toBe(2)
      expect(dangling.stderr).toContain("Missing value for --mic-input")

      const flagLike = yield* runCli(["--watch", "--desktop-input", "-q"])
      expect(flagLike.code).toBe(2)
      expect(flagLike.stderr).toContain("Missing value for --desktop-input")

      const unknown = yield* runCli(["--watch", "--unknown-flag"])
      expect(unknown.code).toBe(2)
      expect(unknown.stderr).toContain("Unknown argument: --unknown-flag")

      expect(srv.requestsOf("ToggleInputMute")).toHaveLength(0)
    }).pipe(Effect.scoped),
  )

  it("sanitizes markup brackets and keeps streamModeSupported false for obs-only state in Store.js", () => {
    const source = readFileSync(STORE_JS, "utf8").replace(/^\.pragma library\s*/, "")
    const context = vm.createContext({
      synced: undefined as Record<string, unknown> | undefined,
    })
    vm.runInContext(source, context)
    const result = vm.runInContext(
      `
      var captured = null;
      var panel = {
        startBridge: function() {},
        stopBridge: function() {},
        syncFromStore: function(st) { captured = st; },
        onBridgeAction: function() {}
      };
      register(panel);
      handleLine(JSON.stringify({
        type: "state",
        state: {
          connected: true,
          currentScene: "<img src=x>UntrustedScene",
          scenes: ["Main", "<script>alert(1)</script>"]
        }
      }));
      ({
        sanitized: sanitizePlainText("<b>hi</b>\\n\\tthere", 40),
        scene: captured.currentScene,
        secondScene: captured.scenes[1],
        streamModeSupported: captured.streamModeSupported
      });
      `,
      context,
    ) as { sanitized: string; scene: string; secondScene: string; streamModeSupported: boolean }
    expect(result.sanitized).toBe("bhi/b there")
    expect(result.scene).not.toContain("<")
    expect(result.scene).not.toContain(">")
    expect(result.secondScene).not.toContain("<")
    expect(result.secondScene).not.toContain(">")
    expect(result.streamModeSupported).toBe(false)
  })

  it("truncates by Unicode code points in Store.js without splitting surrogate pairs", () => {
    const source = readFileSync(STORE_JS, "utf8").replace(/^\.pragma library\s*/, "")
    const context = vm.createContext({})
    vm.runInContext(
      // Mirror Qt 6.12.1's QML JS engine, where Array.from(string) splits UTF-16 code units.
      "Array.from = function(s) { return String(s).split(''); }",
      context,
    )
    vm.runInContext(source, context)
    const eightyAscii = "a".repeat(80)
    const seventyNinePlusEmoji = `${"a".repeat(79)}🎙`
    const seventyNinePlusEmojiAndX = `${seventyNinePlusEmoji}x`
    const eightyPlusEmoji = `${eightyAscii}🎙`
    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)
    const result = vm.runInContext(
      `
      var captured = null;
      var panel = {
        startBridge: function() {},
        stopBridge: function() {},
        syncFromStore: function(st) { captured = st; },
        onBridgeAction: function() {}
      };
      register(panel);
      handleLine(JSON.stringify({
        type: "state",
        state: {
          connected: true,
          lowerThirdName: ${JSON.stringify(seventyNinePlusEmoji)}
        }
      }));
      var preserved = captured.lowerThirdName;
      handleLine(JSON.stringify({
        type: "state",
        state: {
          connected: true,
          lowerThirdName: ${JSON.stringify(seventyNinePlusEmojiAndX)}
        }
      }));
      var truncatedAfterEmoji = captured.lowerThirdName;
      handleLine(JSON.stringify({
        type: "state",
        state: {
          connected: true,
          lowerThirdName: ${JSON.stringify(eightyPlusEmoji)}
        }
      }));
      ({
        preserved: preserved,
        truncatedAfterEmoji: truncatedAfterEmoji,
        truncatedAtBoundary: captured.lowerThirdName,
        direct: sanitizePlainText(${JSON.stringify(seventyNinePlusEmojiAndX)}, 80),
        droppedHigh: sanitizePlainText("\\uD83Cok", 80),
        droppedLow: sanitizePlainText("\\uDF99ok", 80),
        droppedHighBeforeAscii: sanitizePlainText("\\uD83Cx", 80)
      });
      `,
      context,
    ) as {
      preserved: string
      truncatedAfterEmoji: string
      truncatedAtBoundary: string
      direct: string
      droppedHigh: string
      droppedLow: string
      droppedHighBeforeAscii: string
    }
    expect(result.preserved).toBe(seventyNinePlusEmoji)
    expect(result.truncatedAfterEmoji).toBe(seventyNinePlusEmoji)
    expect(result.truncatedAtBoundary).toBe(eightyAscii)
    expect(result.direct).toBe(seventyNinePlusEmoji)
    expect(result.droppedHigh).toBe("ok")
    expect(result.droppedLow).toBe("ok")
    expect(result.droppedHighBeforeAscii).toBe("x")
    for (const value of Object.values(result)) {
      expect(hasLoneSurrogate(value)).toBe(false)
      expect(() => encodeURIComponent(value)).not.toThrow()
    }
  })
})
