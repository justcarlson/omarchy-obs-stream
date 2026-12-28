/**
 * A stateful stand-in for the desktop commands the engine runs: `hyprctl`,
 * `omarchy-shell`, `omarchy-toggle-idle`, `omarchy-toggle-nightlight` and
 * `pactl`. It keeps real state, so tests assert on what the desktop looks like
 * after a run and not on which calls were made.
 *
 * The Lua reader is strict on purpose: a rule chunk that does not have the exact
 * expected shape is an error, the way a Lua syntax error is in Hyprland.
 */
import { Cause, Effect, Layer, Match, Option, Queue, Result, Stream } from "effect"
import { Shell, ShellError } from "../../src/shell.ts"

// --- Lua ----------------------------------------------------------------------

export interface LuaChunk {
  /** The code with every string literal replaced by `S`. */
  readonly skeleton: string
  /** The decoded value of every string literal, in order. */
  readonly strings: ReadonlyArray<string>
}

const parseLuaChunk = (chunk: string): Result.Result<LuaChunk, string> => {
  let skeleton = ""
  const strings: Array<string> = []
  let index = 0
  while (index < chunk.length) {
    const char = chunk[index] ?? ""
    if (char !== '"') {
      skeleton += char
      index++
      continue
    }
    index++
    let value = ""
    for (;;) {
      const next = chunk[index]
      if (next === undefined) return Result.fail("unfinished string")
      if (next === "\n" || next === "\r") return Result.fail("newline in string")
      index++
      if (next === '"') break
      if (next !== "\\") {
        value += next
        continue
      }
      const escaped = chunk[index]
      if (escaped === undefined) return Result.fail("unfinished escape")
      if (escaped === "\\" || escaped === '"') {
        value += escaped
        index++
      } else if (/[0-9]/.test(escaped)) {
        let digits = ""
        while (digits.length < 3 && /[0-9]/.test(chunk[index] ?? "")) digits += chunk[index++]
        const code = Number(digits)
        if (code > 255) return Result.fail("decimal escape too large")
        value += String.fromCharCode(code)
      } else {
        return Result.fail(`invalid escape \\${escaped}`)
      }
    }
    strings.push(value)
    skeleton += "S"
  }
  return Result.succeed({ skeleton, strings })
}

/** Read the string literals of a Lua chunk. Throws via Effect.runSync on syntax errors. */
export const readLua = (chunk: string): LuaChunk =>
  Result.match(parseLuaChunk(chunk), {
    onSuccess: (lua) => lua,
    onFailure: (reason) => Effect.runSync(Effect.fail(reason)),
  })

const LAYER_ON =
  "hl.layer_rule({ name = S, match = { namespace = S }, no_screen_share = true, enabled = true })"
const WINDOW_ON =
  /^hl\.window_rule\(\{ name = S, match = \{ (class|title|tag) = S \}, no_screen_share = true, enabled = true \}\)$/
const OFF = /^hl\.(layer_rule|window_rule)\(\{ name = S, enabled = false \}\)$/
const TAG_DISPATCH = "hl.dispatch(hl.dsp.window.tag({ tag = S, window = S }))"

export interface ActiveRule {
  readonly kind: "layer" | "class" | "title" | "tag"
  readonly pattern: string
}

// --- Desktop ------------------------------------------------------------------

export interface DesktopClient {
  address: string
  class: string
  title: string
  tags: Array<string>
}

export interface DesktopSinkInput {
  index: number
  mute: boolean
  app: string
}

export interface HexDesktopOptions {
  readonly installed?: boolean
  readonly running?: boolean
  readonly duckVolume?: number
  /** Simulate `hex logs` exiting immediately because `live.ndjson` does not exist yet. */
  readonly logsMissing?: boolean
}

export interface DesktopOptions {
  readonly dnd?: boolean
  readonly stayAwake?: boolean
  readonly barHidden?: boolean
  readonly nightlight?: { readonly enabled: boolean; readonly temperature: number | null }
  readonly sinkInputs?: ReadonlyArray<DesktopSinkInput>
  readonly clients?: ReadonlyArray<DesktopClient>
  readonly focused?: string
  readonly hex?: HexDesktopOptions
  /** Say how a call fails. `exit` returns exit code 1, `missing` is a binary that is not installed. */
  readonly fail?: (command: string, args: ReadonlyArray<string>) => "exit" | "missing" | undefined
}

export interface HexDesktopController {
  installed: boolean
  running: boolean
  duckVolume: number
  logsMissing: boolean
  /** Number of times `hex logs -n 0 --follow` was attached. */
  readonly followStarts: () => number
  /** Push a raw line to the active `hex logs --follow` stream. */
  readonly pushLine: (line: string) => void
  /** Push a JSON event to the active `hex logs --follow` stream. */
  readonly emit: (event: Record<string, unknown>) => void
  /** Terminate the active `hex logs --follow` stream to simulate a crash or rotation. */
  readonly closeFollow: () => void
}

export interface Desktop {
  readonly state: {
    dnd: boolean
    dismissedNotifications: number
    stayAwake: boolean
    barHidden: boolean
    /** `identity` while night light is off, else the temperature. */
    nightlight: number | "identity" | null
    sinkInputs: Array<DesktopSinkInput>
    clients: Array<DesktopClient>
    focused: string | undefined
  }
  /** Every call, as `command arg arg`. */
  readonly calls: Array<string>
  /** Every `hyprctl eval` chunk, in order. */
  readonly evals: Array<string>
  /** Rules that are on right now, by name. */
  readonly rules: Map<string, ActiveRule>
  /** Fake Hex CLI state and log stream controls. */
  readonly hex: HexDesktopController
  /** Change how calls fail while a test runs. */
  fail: NonNullable<DesktopOptions["fail"]>
  readonly layer: Layer.Layer<Shell>
}

export const makeDesktop = (options: DesktopOptions = {}): Desktop => {
  const state: Desktop["state"] = {
    dnd: options.dnd ?? false,
    dismissedNotifications: 0,
    stayAwake: options.stayAwake ?? false,
    barHidden: options.barHidden ?? false,
    nightlight:
      options.nightlight === undefined || !options.nightlight.enabled ? null : options.nightlight.temperature,
    sinkInputs: (options.sinkInputs ?? []).map((input) => ({ ...input })),
    clients: (options.clients ?? []).map((client) => ({ ...client, tags: [...client.tags] })),
    focused: options.focused,
  }
  const nightlightAtStart = options.nightlight ?? { enabled: false, temperature: null }
  const calls: Array<string> = []
  const evals: Array<string> = []
  const rules = new Map<string, ActiveRule>()
  const hexState = {
    installed: options.hex?.installed ?? false,
    running: options.hex?.running ?? true,
    duckVolume: options.hex?.duckVolume ?? 0.2,
    logsMissing: options.hex?.logsMissing ?? false,
  }
  let hexFollowStarts = 0
  let hexQueue: Queue.Queue<string, Cause.Done> | undefined
  const hex: HexDesktopController = {
    get installed() {
      return hexState.installed
    },
    set installed(value: boolean) {
      hexState.installed = value
    },
    get running() {
      return hexState.running
    },
    set running(value: boolean) {
      hexState.running = value
    },
    get duckVolume() {
      return hexState.duckVolume
    },
    set duckVolume(value: number) {
      hexState.duckVolume = value
    },
    get logsMissing() {
      return hexState.logsMissing
    },
    set logsMissing(value: boolean) {
      hexState.logsMissing = value
    },
    followStarts: () => hexFollowStarts,
    pushLine: (line) => {
      if (hexQueue !== undefined) Queue.offerUnsafe(hexQueue, line)
    },
    emit: (event) => {
      if (hexQueue !== undefined) Queue.offerUnsafe(hexQueue, JSON.stringify(event))
    },
    closeFollow: () => {
      if (hexQueue !== undefined) {
        Queue.endUnsafe(hexQueue)
        hexQueue = undefined
      }
    },
  }
  const desktop: Desktop = {
    state,
    calls,
    evals,
    rules,
    hex,
    fail: options.fail ?? (() => undefined),
    get layer() {
      return Layer.succeed(Shell, Shell.of({ run, spawnLines }))
    },
  }

  const ok = (stdout = "") => ({ exitCode: 0, stdout })
  const json = (value: unknown) => ok(JSON.stringify(value))

  const applyEval = (chunk: string) => {
    const lines = chunk.split("\n")
    const changes: Array<() => void> = []
    for (const line of lines) {
      const parsed = parseLuaChunk(line)
      if (Result.isFailure(parsed)) return `error: ${parsed.failure}`
      const lua = parsed.success
      const name = lua.strings[0] ?? ""
      if (lua.skeleton === LAYER_ON) {
        changes.push(() => rules.set(name, { kind: "layer", pattern: lua.strings[1] ?? "" }))
        continue
      }
      const window = WINDOW_ON.exec(lua.skeleton)
      if (window !== null) {
        const kind = window[1] as "class" | "title" | "tag"
        changes.push(() => rules.set(name, { kind, pattern: lua.strings[1] ?? "" }))
        continue
      }
      if (OFF.test(lua.skeleton)) {
        changes.push(() => rules.delete(name))
        continue
      }
      if (lua.skeleton === TAG_DISPATCH) {
        const tag = lua.strings[0] ?? ""
        const address = (lua.strings[1] ?? "").replace(/^address:/, "")
        changes.push(() => {
          const client = state.clients.find((entry) => entry.address === address)
          if (client === undefined) return
          const tagName = tag.slice(1)
          client.tags = tag.startsWith("+")
            ? [...new Set([...client.tags, tagName])]
            : client.tags.filter((entry) => entry !== tagName)
        })
        continue
      }
      return `error: unexpected code: ${lua.skeleton}`
    }
    for (const change of changes) change()
    return ""
  }

  const run = (command: string, args: ReadonlyArray<string>) =>
    Effect.suspend(() => {
      calls.push(
        [command, ...args.map((arg) => (command === "hyprctl" && args[0] === "eval" ? "<lua>" : arg))].join(
          " ",
        ),
      )
      if (command === "hyprctl" && args[0] === "eval") evals.push(args[1] ?? "")
      const failure = desktop.fail(command, args)
      if (failure === "missing") return Effect.fail(new ShellError({ command, message: "not found" }))
      if (failure === "exit") return Effect.succeed({ exitCode: 1, stdout: "" })

      const key = [command, ...args].join(" ")
      return Option.getOrElse(
        Match.value(command).pipe(
          Match.when("omarchy-shell", () => {
            if (key === "omarchy-shell notifications isDnd")
              return Effect.succeed(ok(state.dnd ? "on" : "off"))
            if (key === "omarchy-shell notifications setDnd on") state.dnd = true
            else if (key === "omarchy-shell notifications setDnd off") state.dnd = false
            else if (key === "omarchy-shell notifications dismissAll") state.dismissedNotifications += 1
            else return Effect.succeed({ exitCode: 2, stdout: "" })
            return Effect.succeed(ok())
          }),
          Match.when("omarchy-toggle-enabled", () => {
            if (key === "omarchy-toggle-enabled bar-off") {
              return Effect.succeed({ exitCode: state.barHidden ? 0 : 1, stdout: "" })
            }
            return Effect.succeed({ exitCode: 1, stdout: "" })
          }),
          Match.when("omarchy-toggle-bar", () => {
            if (key === "omarchy-toggle-bar on") state.barHidden = true
            else if (key === "omarchy-toggle-bar off") state.barHidden = false
            else return Effect.succeed({ exitCode: 2, stdout: "" })
            return Effect.succeed(ok())
          }),
          Match.when("omarchy-toggle-idle", () => {
            if (key === "omarchy-toggle-idle --status")
              return Effect.succeed(json({ enabled: state.stayAwake }))
            if (key === "omarchy-toggle-idle stay-awake") state.stayAwake = true
            else if (key === "omarchy-toggle-idle allow-idle") state.stayAwake = false
            else return Effect.succeed({ exitCode: 2, stdout: "" })
            return Effect.succeed(ok())
          }),
          Match.when("omarchy-toggle-nightlight", () =>
            Effect.succeed(
              json({ enabled: nightlightAtStart.enabled, temperature: nightlightAtStart.temperature }),
            ),
          ),
          Match.when("pactl", () => {
            if (key === "pactl -f json list sink-inputs") {
              return Effect.succeed(
                json(
                  state.sinkInputs.map((input) => ({
                    index: input.index,
                    mute: input.mute,
                    properties: { "application.name": input.app },
                  })),
                ),
              )
            }
            if (args[0] === "set-sink-input-mute") {
              const input = state.sinkInputs.find((entry) => String(entry.index) === args[1])
              if (input === undefined) return Effect.succeed({ exitCode: 1, stdout: "" })
              input.mute = args[2] === "1"
              return Effect.succeed(ok())
            }
            return Effect.succeed({ exitCode: 2, stdout: "" })
          }),
          Match.when("hyprctl", () => {
            if (args[0] === "eval") return Effect.succeed(ok(applyEval(args[1] ?? "")))
            if (args[0] === "hyprsunset") {
              if (args[1] === "identity") state.nightlight = "identity"
              else if (args[1] === "temperature") state.nightlight = Number(args[2])
              return Effect.succeed(ok("ok"))
            }
            if (args[0] === "clients") return Effect.succeed(json(state.clients))
            if (args[0] === "activewindow") {
              const focused = state.clients.find((client) => client.address === state.focused)
              return Effect.succeed(json(focused ?? {}))
            }
            if (args[0] === "dispatch" && args[1] === "tagwindow") {
              const tag = args[2] ?? ""
              const address = (args[3] ?? "").replace(/^address:/, "")
              const client = state.clients.find((entry) => entry.address === address)
              if (client === undefined) return Effect.succeed(ok("No such window found"))
              const name = tag.slice(1)
              client.tags = tag.startsWith("+")
                ? [...new Set([...client.tags, name])]
                : client.tags.filter((entry) => entry !== name)
              return Effect.succeed(ok("ok"))
            }
            return Effect.succeed({ exitCode: 2, stdout: "" })
          }),
          Match.when("hex", () => {
            if (!hexState.installed) return Effect.fail(new ShellError({ command, message: "not found" }))
            if (!hexState.running) return Effect.succeed({ exitCode: 3, stdout: "" })
            if (key === "hex settings get recording_duck_volume --json") {
              return Effect.succeed(
                json({
                  version: 6,
                  status: "settings",
                  settings: [
                    {
                      key: "recording_duck_volume",
                      value: hexState.duckVolume,
                      kind: "number",
                      writable: true,
                      available: true,
                    },
                  ],
                }),
              )
            }
            return Effect.succeed({ exitCode: 2, stdout: "" })
          }),
          Match.option,
        ),
        () => Effect.fail(new ShellError({ command, message: "not found" })),
      )
    })

  const spawnLines = (command: string, args: ReadonlyArray<string>): Stream.Stream<string, ShellError> =>
    Stream.unwrap(
      Effect.suspend(() => {
        calls.push([command, ...args].join(" "))
        const failure = desktop.fail(command, args)
        if (failure === "missing") return Effect.fail(new ShellError({ command, message: "not found" }))
        if (command !== "hex" || !hexState.installed) {
          return Effect.fail(new ShellError({ command, message: "not found" }))
        }
        hexFollowStarts += 1
        if (hexState.logsMissing) return Effect.succeed(Stream.empty)
        return Queue.unbounded<string, Cause.Done>().pipe(
          Effect.map((queue) => {
            hexQueue = queue
            return Stream.fromQueue(queue)
          }),
        )
      }),
    )

  return desktop
}
