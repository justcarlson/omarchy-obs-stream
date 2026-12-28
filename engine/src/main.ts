#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, Layer, Stdio, Stream } from "effect"
import { engineLayer } from "./app.ts"
import { formatUsage, parseArgs } from "./cli.ts"
import { Emitter, runStatus, runWatch } from "./engine.ts"
import { Paths } from "./paths.ts"
import { Shell } from "./shell.ts"

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const cli = parseArgs(yield* stdio.args)
  if (cli.command === "help") {
    yield* Effect.sync(() => {
      process.stdout.write(formatUsage("obs-stream-bridge"))
    })
    return
  }
  if (cli.command === "usage") {
    yield* Effect.sync(() => {
      if (cli.error !== undefined) process.stderr.write(`obs-stream-bridge: ${cli.error}\n`)
      process.stderr.write(formatUsage("obs-stream-bridge"))
      process.exitCode = 2
    })
    return
  }

  const live = Layer.mergeAll(
    engineLayer({
      micInput: cli.micInput,
      desktopInput: cli.desktopInput,
      lowerThirdSource: cli.lowerThirdSource,
      autoReconnect: cli.command === "watch",
    }),
    Emitter.layerStdout,
  ).pipe(Layer.provideMerge(Layer.mergeAll(Shell.layer, Paths.layer)), Layer.provideMerge(NodeServices.layer))

  const options = { panicScene: cli.panicScene }
  const body =
    cli.command === "status"
      ? runStatus(options).pipe(
          Effect.flatMap((state) =>
            Effect.sync(() => process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)),
          ),
        )
      : runWatch(
          options,
          stdio.stdin.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.catchCause(() => Stream.empty),
          ),
        )
  yield* body.pipe(Effect.provide(live))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
