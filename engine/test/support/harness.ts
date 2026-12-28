/**
 * Starts the whole engine against a real mock OBS server and a stateful fake
 * desktop. Everything on disk goes to a temp directory.
 */
import { NodeServices } from "@effect/platform-node"
import { it } from "@effect/vitest"
import { Cause, Effect, Fiber, FileSystem, Layer, Option, Queue, Schema, type Scope, Stream } from "effect"

class HarnessError extends Schema.TaggedError<HarnessError, { readonly brand: unique symbol }>()(
  "HarnessError",
  { message: Schema.String },
) {}
import { engineLayer } from "../../src/app.ts"
import { Emitter, runWatch } from "../../src/engine.ts"
import { Paths, type PathsShape } from "../../src/paths.ts"
import type { BridgeState, OutboundMessage } from "../../src/protocol.ts"
import { makeDesktop, type Desktop, type DesktopOptions } from "./desktop.ts"
import { mockObs, SECRET_PASSWORD, type MockObs, type MockObsOptions } from "./mock-obs.ts"

export interface TestEnv {
  readonly dir: string
  readonly paths: PathsShape
  readonly desktop: Desktop
  readonly obs: MockObs
  readonly read: (path: string) => Effect.Effect<Option.Option<string>>
  readonly write: (path: string, text: string, mode?: number) => Effect.Effect<void>
  readonly mode: (path: string) => Effect.Effect<number | undefined>
}

export interface EnvOptions {
  readonly obs?: MockObsOptions
  readonly desktop?: DesktopOptions
  /** The password in the OBS config file, when it should differ from the one the server wants. */
  readonly configPassword?: string
  /** Content of `obs-stream-privacy.json`. Objects are written as JSON, strings as they are. */
  readonly privacy?: unknown
  /** Content of a leftover crash-recovery snapshot, written with mode 0600 before the engine starts. */
  readonly snapshot?: unknown
}

const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value))

export const makeEnv = (
  options: EnvOptions = {},
): Effect.Effect<TestEnv, HarnessError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "obs-stream-test-" })
      .pipe(Effect.catch((failure) => Effect.fail(new HarnessError({ message: String(failure) }))))
    const obs = yield* mockObs(options.obs)
    const desktop = makeDesktop(options.desktop)
    const paths: PathsShape = {
      obsConfigCandidates: [`${dir}/obs-ws.json`],
      privacyConfig: `${dir}/config/omarchy/obs-stream-privacy.json`,
      snapshot: `${dir}/state/omarchy/obs-stream-mode.json`,
      status: `${dir}/state/omarchy/stream-mode.json`,
    }
    const write = (path: string, text: string, mode = 0o644) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true })
        yield* fs.writeFileString(path, text, { mode })
        yield* fs.chmod(path, mode)
      }).pipe(Effect.ignore)

    yield* write(
      paths.obsConfigCandidates[0] ?? "",
      JSON.stringify({
        server_enabled: true,
        server_port: obs.port,
        server_password: options.configPassword ?? options.obs?.password ?? SECRET_PASSWORD,
        auth_required: true,
      }),
    )
    if (options.privacy !== undefined) yield* write(paths.privacyConfig, asText(options.privacy))
    if (options.snapshot !== undefined) yield* write(paths.snapshot, asText(options.snapshot), 0o600)

    return {
      dir,
      paths,
      desktop,
      obs,
      read: (path) => fs.readFileString(path).pipe(Effect.option),
      write,
      mode: (path) =>
        fs.stat(path).pipe(
          Effect.map((info) => info.mode & 0o777),
          Effect.orElseSucceed(() => undefined),
        ),
    } satisfies TestEnv
  })

export interface Engine {
  readonly env: TestEnv
  /** Every message the engine wrote, in order. */
  readonly messages: Array<OutboundMessage>
  /** Send one NDJSON command line. */
  readonly send: (command: Record<string, unknown>) => Effect.Effect<void>
  /** Send raw text as one input line. */
  readonly sendRaw: (line: string) => Effect.Effect<void>
  /** Wait until `check` holds. Fails the test when it never does. */
  readonly until: <A>(
    label: string,
    check: () => A | undefined | false,
    timeout?: number,
  ) => Effect.Effect<A, HarnessError>
  /** The newest `state` message. */
  readonly state: () => BridgeState
  /** Close the input and wait for the shutdown rollback to finish. */
  readonly stop: Effect.Effect<void>
  /** The `action` messages for one command, in order. */
  readonly actions: (action: string) => ReadonlyArray<Extract<OutboundMessage, { type: "action" }>>
  /** Send a command and wait for its action reply. */
  readonly call: (
    command: Record<string, unknown> & { cmd: string },
  ) => Effect.Effect<Extract<OutboundMessage, { type: "action" }>, HarnessError>
}

/** Poll until `check` returns something truthy, for at most `timeout` ms of real time. */
export const eventually = <A>(
  label: string,
  check: () => A | undefined | false,
  timeout = 8000,
): Effect.Effect<A, HarnessError> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeout
    for (;;) {
      const value = check()
      if (value !== undefined && value !== false) return value
      if (Date.now() > deadline)
        return yield* new HarnessError({ message: `Timed out waiting for: ${label}` })
      yield* Effect.sleep("20 millis")
    }
  })

export const startEngine = (
  env: TestEnv,
  options: { readonly panicScene?: string; readonly desktopInput?: string } = {},
): Effect.Effect<Engine, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const messages: Array<OutboundMessage> = []
    const lines = yield* Queue.unbounded<string, Cause.Done>()
    const platform = Layer.mergeAll(env.desktop.layer, Paths.layerFor(env.paths))
    const layer = Layer.mergeAll(
      engineLayer({
        lowerThirdSource: "Lower Third",
        desktopInput: options.desktopInput,
        retryDelay: "80 millis",
      }).pipe(Layer.provide(platform)),
      Emitter.layerCollect(messages),
      Paths.layerFor(env.paths),
    )
    const fiber = yield* runWatch(options, Stream.fromQueue(lines)).pipe(
      Effect.provide(layer),
      Effect.forkScoped,
    )
    const stop = Effect.gen(function* () {
      yield* Queue.end(lines)
      yield* Fiber.join(fiber)
    }).pipe(Effect.ignore)
    // The last thing a test does is close the input, so rollback always runs.
    yield* Effect.addFinalizer(() => stop)

    const stateOf = () => {
      const last = messages.findLast((message) => message.type === "state")
      return last?.type === "state" ? last.state : undefined
    }
    const actions = (action: string) =>
      messages.filter(
        (message): message is Extract<OutboundMessage, { type: "action" }> =>
          message.type === "action" && message.action === action,
      )
    const until = <A>(label: string, check: () => A | undefined | false, timeout?: number) =>
      eventually(label, check, timeout)
    const sendRaw = (line: string) => Queue.offer(lines, line).pipe(Effect.asVoid)
    const send = (command: Record<string, unknown>) => sendRaw(JSON.stringify(command))

    return {
      env,
      messages,
      send,
      sendRaw,
      until,
      state: () => {
        const state = stateOf()
        if (state === undefined) {
          return Effect.runSync(Effect.fail(new HarnessError({ message: "no state message yet" })))
        }
        return state
      },
      stop,
      actions,
      call: (command) =>
        Effect.gen(function* () {
          const before = actions(command.cmd).length
          yield* send(command)
          return yield* until(`reply to ${command.cmd}`, () => actions(command.cmd)[before])
        }),
    } satisfies Engine
  })

/** Start the engine and wait for the first state message that shows OBS connected. */
export const startConnected = (
  env: TestEnv,
  options: { readonly panicScene?: string; readonly desktopInput?: string } = {},
) =>
  Effect.gen(function* () {
    const engine = yield* startEngine(env, options)
    yield* engine.until("OBS connected", () => {
      const last = engine.messages.findLast((message) => message.type === "state")
      return last?.type === "state" && last.state.connected === true
    })
    return engine
  })

/** A live-clock test (real sockets, real time) with the Node file system provided. */
export const live = (
  name: string,
  body: () => Effect.Effect<void, unknown, FileSystem.FileSystem | Scope.Scope>,
) => it.live(name, () => body().pipe(Effect.provide(NodeServices.layer)))
