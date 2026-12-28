/**
 * The bridge process: OBS client + Stream Mode machine + the NDJSON loop.
 * `runWatch` serves the panel. `runStatus` prints one snapshot and exits.
 */
import { createEffectActor, join, send, sendAndAwait, snapshots, waitFor } from "@xstate/effect"
import {
  Cause,
  Clock,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Option,
  Queue,
  Semaphore,
  Stdio,
  Stream,
} from "effect"
import { DEFAULT_PANIC_SCENE, loadPrivacyConfig } from "./config.ts"
import { duckSetup } from "./duck.ts"
import { StreamModeEffects } from "./effects.ts"
import { writeAtomic } from "./files.ts"
import { Hex } from "./hex.ts"
import { deriveActive, initialContext, streamModeSetup, type MachineContext } from "./machine.ts"
import { Obs, type ActionResult } from "./obs.ts"
import { Paths } from "./paths.ts"
import { RecoveryStore } from "./recovery.ts"
import {
  decodeInboundLine,
  encodeOutbound,
  encodeStatus,
  type BridgeState,
  type InboundCommand,
  type ObsState,
  type OutboundMessage,
  type StreamModeStatus,
} from "./protocol.ts"
import { cleanStr } from "./text.ts"

/** Where outbound NDJSON messages go: stdout in production, a list in tests. */
export class Emitter extends Context.Service<
  Emitter,
  { readonly emit: (message: OutboundMessage) => Effect.Effect<void> }
>()("omarchy-obs-stream/Emitter") {
  /** One JSON line per message on stdout. Writes go through a queue, so lines never interleave. */
  static readonly layerStdout = Layer.effect(
    Emitter,
    Effect.gen(function* () {
      const stdio = yield* Stdio.Stdio
      const lines = yield* Queue.unbounded<string, Cause.Done>()
      const writer = yield* Stream.fromQueue(lines).pipe(
        Stream.run(stdio.stdout({ endOnDone: false })),
        Effect.ignore,
        Effect.forkDetach,
      )
      // Closing the layer ends the queue and waits for the last lines to reach stdout.
      yield* Effect.addFinalizer(() => Queue.end(lines).pipe(Effect.andThen(Fiber.join(writer))))
      return Emitter.of({
        emit: (message) => Queue.offer(lines, `${encodeOutbound(message)}\n`).pipe(Effect.asVoid),
      })
    }),
  )

  static readonly layerCollect = (sink: Array<OutboundMessage>) =>
    Layer.succeed(
      Emitter,
      Emitter.of({
        emit: (message) =>
          Effect.sync(() => {
            sink.push(message)
          }),
      }),
    )
}

export interface EngineOptions {
  /** `--panic-scene`. Beats the privacy config. */
  readonly panicScene?: string | undefined
}

/** The most the engine waits for a desktop or OBS step that a command started. */
const OP_TIMEOUT = "10 seconds"

const resolveSettings = (options: EngineOptions) =>
  Effect.gen(function* () {
    const config = yield* loadPrivacyConfig
    const requested = cleanStr(options.panicScene ?? config.panicScene ?? "", 120)
    return {
      autoActivate: config.autoActivate ?? true,
      panicScene: requested !== "" ? requested : DEFAULT_PANIC_SCENE,
      duckOnDictation: config.duckOnDictation ?? true,
      duckVolume: config.duckVolume ?? null,
    }
  })

export const composeState = (obs: ObsState, context: MachineContext): BridgeState => ({
  ...obs,
  streamModeActive: context.active,
  streamModeMode: context.mode,
  streamModeAutoActivate: context.mode === "auto",
  panicActive: context.panic !== null,
  panicScene: context.panicScene,
  cloakedRuleCount: context.cloakedRuleCount,
  cloakedWindowCount: context.cloakedWindowCount,
  focusedWindowCloaked: context.focusedWindowCloaked,
  dndActive: context.dndActive,
  stayAwakeActive: context.stayAwakeActive,
  barCloaked: context.barCloaked,
})

const toAction = (
  action: string,
  ok: boolean,
  message: string,
  notify: boolean,
  data?: Record<string, unknown>,
) =>
  ({
    type: "action",
    action: cleanStr(action, 48),
    ok,
    message: cleanStr(message, 160),
    notify,
    ...(data !== undefined ? { data } : {}),
  }) satisfies OutboundMessage

const fromResult = (action: string, result: ActionResult): OutboundMessage => ({
  type: "action",
  action: result.action,
  ok: result.ok,
  message: result.message,
  notify: result.notify,
  ...(result.data !== undefined ? { data: result.data } : {}),
})

/** `--status`: read OBS once and return the state. Stream Mode fields come from the config. */
export const runStatus = (options: EngineOptions) =>
  Effect.gen(function* () {
    const obs = yield* Obs
    const settings = yield* resolveSettings(options)
    const state = yield* obs.snapshotOnce
    const context = initialContext(settings)
    const active = deriveActive({
      ...context,
      obsConnected: state.connected,
      streaming: state.streaming,
      recording: state.recording,
    })
    return composeState(state, { ...context, active })
  })

/** `--watch`: run until the input ends or the fiber is interrupted, then undo everything. */
export const runWatch = (options: EngineOptions, lines: Stream.Stream<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Paths
      const obs = yield* Obs
      const hex = yield* Hex
      const store = yield* RecoveryStore
      const effects = yield* StreamModeEffects
      const emitter = yield* Emitter
      const settings = yield* resolveSettings(options)

      // A crash can leave the cloak rules or Do Not Disturb on. Undo that before anything else.
      yield* effects.recover

      const loadedSnapshot = yield* store.load
      const recoveredDuck = Option.isSome(loadedSnapshot) ? (loadedSnapshot.value.desktopDuck ?? null) : null

      const actor = yield* createEffectActor(streamModeSetup, { input: settings })
      const duckActor = yield* createEffectActor(duckSetup, {
        input: {
          enabled: settings.duckOnDictation,
          configuredDuckVolume: settings.duckVolume,
          recoveredDuck,
        },
      })

      // --- Output: state messages and the public status file -------------------
      const publishLock = Semaphore.makeUnsafe(1)
      let lastStateJson = ""
      let lastStatusJson = ""
      /** Set once shutdown has written its final status, so a late publish cannot overwrite it. */
      let closed = false

      const writeStatus = (status: Omit<StreamModeStatus, "updatedAt">) =>
        Effect.gen(function* () {
          if (closed) return
          const json = JSON.stringify(status)
          if (json === lastStatusJson) return
          lastStatusJson = json
          const now = yield* Clock.currentTimeMillis
          yield* writeAtomic(
            paths.status,
            `${encodeStatus({ ...status, updatedAt: new Date(now).toISOString() })}\n`,
            0o644,
          ).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.ignore)
        })

      const publish = (force: boolean) =>
        publishLock.withPermits(1)(
          Effect.gen(function* () {
            const obsState = yield* obs.state
            const context = actor.getSnapshot().context
            const state = composeState(obsState, context)
            const json = JSON.stringify(state)
            yield* writeStatus({
              active: context.active,
              mode: context.mode,
              panicActive: context.panic !== null,
              cloakedRuleCount: context.cloakedRuleCount,
              cloakedWindowCount: context.cloakedWindowCount,
            })
            if (force || json !== lastStateJson) {
              lastStateJson = json
              yield* emitter.emit({ type: "state", state })
            }
          }),
        )

      const sendObsState = (state: ObsState) =>
        send(actor, {
          type: "OBS_STATE_CHANGED",
          connected: state.connected,
          streaming: state.streaming,
          recording: state.recording,
          currentScene: state.currentScene,
          micMuted: state.micMuted,
        }).pipe(
          Effect.andThen(
            send(duckActor, {
              type: "OBS_STATE_CHANGED",
              connected: state.connected,
              desktopAvailable: state.desktopAvailable,
            }),
          ),
        )

      yield* obs.changes.pipe(
        Stream.runForEach((state) => sendObsState(state).pipe(Effect.andThen(publish(false)))),
        Effect.forkScoped,
      )
      yield* obs.volumeChanges.pipe(
        Stream.runForEach((change) =>
          send(duckActor, {
            type: "OBS_VOLUME_CHANGED",
            inputName: change.inputName,
            volumeMul: change.volumeMul,
          }),
        ),
        Effect.forkScoped,
      )
      if (settings.duckOnDictation) {
        yield* hex.dictationEvents.pipe(
          Stream.runForEach((event) =>
            send(duckActor, { type: event.kind === "dictating" ? "HEX_DICTATING" : "HEX_IDLE" }),
          ),
          Effect.forkScoped,
        )
      }
      yield* snapshots(actor).pipe(
        Stream.runForEach(() => publish(false)),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow

      // --- Commands -------------------------------------------------------------
      const streamModeData = (context: MachineContext) => ({
        streamModeActive: context.active,
        streamModeMode: context.mode,
      })

      /** Wait for the step a command started. A step that never answers must not block the loop. */
      const awaitOp = (seq: number) =>
        waitFor(actor, (snapshot) => snapshot.context.lastOp.seq > seq, { timeout: OP_TIMEOUT }).pipe(
          Effect.ignore,
        )

      const handleStreamMode = (cmd: InboundCommand): Effect.Effect<Option.Option<OutboundMessage>> =>
        Effect.gen(function* () {
          const notify = cmd.notify ?? false
          const before = actor.getSnapshot().context
          return yield* Option.getOrElse(
            Match.value(cmd.cmd).pipe(
              Match.when("toggle_stream_mode", () =>
                Effect.gen(function* () {
                  const snapshot = yield* sendAndAwait(actor, { type: "TOGGLE_STREAM_MODE" })
                  const context = snapshot.context
                  return Option.some(
                    toAction(cmd.cmd, true, context.active ? "on" : "off", notify, streamModeData(context)),
                  )
                }),
              ),
              Match.when("set_stream_mode", () =>
                Effect.gen(function* () {
                  const mode = cmd.mode
                  if (mode !== "off" && mode !== "auto" && mode !== "manual") {
                    return Option.some(toAction(cmd.cmd, false, "Invalid mode", false))
                  }
                  const snapshot = yield* sendAndAwait(actor, { type: "SET_STREAM_MODE", mode })
                  return Option.some(toAction(cmd.cmd, true, mode, notify, streamModeData(snapshot.context)))
                }),
              ),
              Match.when("toggle_panic", () =>
                Effect.gen(function* () {
                  const clearing = before.panic !== null
                  const snapshot = yield* sendAndAwait(actor, { type: "TOGGLE_PANIC" })
                  const refused = snapshot.context.lastOp.seq > before.lastOp.seq
                  if (clearing && !before.obsConnected) {
                    return Option.some(toAction(cmd.cmd, true, "cleared", notify, { panicActive: false }))
                  }
                  if (refused) {
                    return Option.some(toAction(cmd.cmd, false, snapshot.context.lastOp.message, notify))
                  }
                  yield* awaitOp(before.lastOp.seq)
                  const after = actor.getSnapshot().context
                  const ok = after.lastOp.seq > before.lastOp.seq ? after.lastOp.ok : false
                  return Option.some(
                    toAction(
                      cmd.cmd,
                      ok,
                      ok ? (clearing ? "cleared" : "engaged") : after.lastOp.message,
                      notify,
                      { panicActive: after.panic !== null },
                    ),
                  )
                }),
              ),
              Match.when("toggle_window_cloak", () =>
                Effect.gen(function* () {
                  yield* sendAndAwait(actor, { type: "TOGGLE_WINDOW_CLOAK" })
                  yield* awaitOp(before.lastOp.seq)
                  const after = actor.getSnapshot().context
                  const answered = after.lastOp.seq > before.lastOp.seq
                  return Option.some(
                    toAction(
                      cmd.cmd,
                      answered && after.lastOp.ok,
                      answered ? after.lastOp.message : "Timed out",
                      notify,
                      {
                        focusedWindowCloaked: after.focusedWindowCloaked,
                        cloakedWindowCount: after.cloakedWindowCount,
                      },
                    ),
                  )
                }),
              ),
              Match.when("hypr_reloaded", () =>
                send(actor, { type: "HYPR_RELOADED" }).pipe(Effect.as(Option.none<OutboundMessage>())),
              ),
              Match.option,
            ),
            () => Effect.succeed(Option.none<OutboundMessage>()),
          )
        }).pipe(
          Effect.orElseSucceed(() => Option.some(toAction(cmd.cmd, false, "Stream Mode is stopping", false))),
        )

      const isStreamModeCommand = (name: string) =>
        name === "toggle_stream_mode" ||
        name === "set_stream_mode" ||
        name === "toggle_panic" ||
        name === "toggle_window_cloak" ||
        name === "hypr_reloaded"

      const handleLine = (line: string) =>
        Effect.gen(function* () {
          const parsed = decodeInboundLine(line)
          if (Option.isNone(parsed)) return
          const cmd = parsed.value
          const reply = isStreamModeCommand(cmd.cmd)
            ? yield* handleStreamMode(cmd)
            : (yield* obs.command(cmd)).pipe(Option.map((result) => fromResult(cmd.cmd, result)))
          // The panel expects fresh state first, then the action that caused it.
          yield* publish(true)
          if (Option.isSome(reply)) yield* emitter.emit(reply.value)
        })

      // --- Shutdown -------------------------------------------------------------
      const shutdown = Effect.gen(function* () {
        yield* send(actor, { type: "SHUTDOWN" })
        yield* send(duckActor, { type: "SHUTDOWN" })
        yield* Effect.all(
          [
            join(actor).pipe(Effect.timeout("20 seconds"), Effect.ignore),
            join(duckActor).pipe(Effect.timeout("5 seconds"), Effect.ignore),
          ],
          { concurrency: 2 },
        )
        yield* publishLock.withPermits(1)(
          Effect.gen(function* () {
            lastStatusJson = ""
            yield* writeStatus({
              active: false,
              mode: actor.getSnapshot().context.mode,
              panicActive: false,
              cloakedRuleCount: 0,
              cloakedWindowCount: 0,
            })
            closed = true
          }),
        )
      }).pipe(Effect.uninterruptible)

      const loop = Effect.gen(function* () {
        yield* obs.start
        yield* obs.maintain.pipe(Effect.forkScoped)
        yield* sendObsState(yield* obs.state)
        yield* publish(true)
        yield* lines.pipe(Stream.runForEach(handleLine))
      })

      yield* loop.pipe(Effect.ensuring(shutdown))
    }),
  )
