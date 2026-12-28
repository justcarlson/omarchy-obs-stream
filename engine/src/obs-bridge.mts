#!/usr/bin/env node
/**
 * Standalone OBS WebSocket v5 bridge (replaces `bin/obs-bridge.py`).
 *
 * Reuses `engine/src/obs.ts` directly and emits the frozen 23-field ObsState
 * and ActionMessage NDJSON protocol without Stream Mode fields.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, Fiber, Layer, Option, Queue, Schema, Stdio, Stream } from "effect"
import { formatUsage, parseArgs } from "./cli.ts"
import { Obs, type ActionResult } from "./obs.ts"
import { Paths } from "./paths.ts"
import { ActionMessage, decodeInboundLine, ObsState } from "./protocol.ts"
import { cleanStr } from "./text.ts"

const ObsOnlyStateMessage = Schema.Struct({
  type: Schema.Literal("state"),
  state: ObsState,
})
const ObsOnlyOutbound = Schema.Union([ObsOnlyStateMessage, ActionMessage])
const encodeObsOutbound = Schema.encodeSync(Schema.fromJsonString(ObsOnlyOutbound))

const toActionMessage = (result: ActionResult) =>
  ({
    type: "action",
    action: cleanStr(result.action, 48),
    ok: result.ok,
    message: cleanStr(result.message, 160),
    notify: result.notify,
    ...(result.data !== undefined ? { data: result.data } : {}),
  }) satisfies typeof ActionMessage.Type

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const cli = parseArgs(yield* stdio.args)
  if (cli.command === "help") {
    yield* Effect.sync(() => {
      process.stdout.write(formatUsage("obs-bridge"))
    })
    return
  }
  if (cli.command === "usage") {
    yield* Effect.sync(() => {
      if (cli.error !== undefined) process.stderr.write(`obs-bridge: ${cli.error}\n`)
      process.stderr.write(formatUsage("obs-bridge"))
      process.exitCode = 2
    })
    return
  }

  const live = Obs.layer({
    micInput: cli.micInput,
    desktopInput: cli.desktopInput,
    lowerThirdSource: cli.lowerThirdSource,
    autoReconnect: cli.command === "watch",
  }).pipe(Layer.provideMerge(Paths.layer), Layer.provideMerge(NodeServices.layer))

  if (cli.command === "status") {
    const snapshot = yield* Obs.use((obs) => obs.snapshotOnce).pipe(Effect.provide(live))
    yield* Effect.sync(() => {
      process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`)
    })
    return
  }

  yield* Effect.scoped(
    Effect.gen(function* () {
      const obs = yield* Obs
      const lines = yield* Queue.unbounded<string, Cause.Done>()
      const writer = yield* Stream.fromQueue(lines).pipe(
        Stream.run(stdio.stdout({ endOnDone: false })),
        Effect.ignore,
        Effect.forkScoped,
      )
      const emit = (message: typeof ObsOnlyOutbound.Type) =>
        Queue.offer(lines, `${encodeObsOutbound(message)}\n`).pipe(Effect.asVoid)

      // Subscribe synchronously before obs.start so the initial state is emitted once with no duplicate.
      const stateStream = yield* obs.subscribe
      yield* stateStream.pipe(
        Stream.runForEach((state) => emit({ type: "state", state })),
        Effect.forkScoped,
      )
      yield* obs.start
      yield* obs.maintain.pipe(Effect.forkScoped)

      const handleLine = (line: string) =>
        Effect.gen(function* () {
          const parsed = decodeInboundLine(line)
          if (Option.isNone(parsed)) return
          const reply = yield* obs.command(parsed.value)
          if (Option.isSome(reply)) yield* emit(toActionMessage(reply.value))
        })

      yield* stdio.stdin.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.catchCause(() => Stream.empty),
        Stream.runForEach(handleLine),
        Effect.ensuring(Queue.end(lines).pipe(Effect.andThen(Fiber.join(writer)), Effect.ignore)),
      )
    }),
  ).pipe(Effect.provide(live))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
