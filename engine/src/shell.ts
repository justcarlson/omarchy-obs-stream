import { Context, Effect, Layer, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export class ShellError extends Schema.TaggedError<ShellError, { readonly brand: unique symbol }>()(
  "ShellError",
  {
    command: Schema.String,
    message: Schema.String,
  },
) {}

export interface ShellResult {
  readonly exitCode: number
  readonly stdout: string
}

/** Runs external commands and streams line-oriented output. A missing binary is a `ShellError`. */
export class Shell extends Context.Service<
  Shell,
  {
    readonly run: (command: string, args: ReadonlyArray<string>) => Effect.Effect<ShellResult, ShellError>
    readonly spawnLines: (command: string, args: ReadonlyArray<string>) => Stream.Stream<string, ShellError>
  }
>()("omarchy-obs-stream/Shell") {
  static readonly layer = Layer.effect(
    Shell,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const run = (command: string, args: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(command, [...args], { stdin: "ignore", stderr: "ignore" }),
            )
            const [stdout, exitCode] = yield* Effect.all(
              [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
              { concurrency: 2 },
            )
            return { exitCode: Number(exitCode), stdout }
          }),
        ).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError((failure) => new ShellError({ command, message: String(failure) })),
        )

      const spawnLines = (command: string, args: ReadonlyArray<string>): Stream.Stream<string, ShellError> =>
        Stream.unwrap(
          spawner.spawn(ChildProcess.make(command, [...args], { stdin: "ignore", stderr: "ignore" })).pipe(
            Effect.mapError((failure) => new ShellError({ command, message: String(failure) })),
            Effect.map((handle) => {
              const exitTail = Stream.fromEffect(
                handle.exitCode.pipe(
                  Effect.mapError((failure) => new ShellError({ command, message: String(failure) })),
                  Effect.asVoid,
                ),
              ).pipe(Stream.drain)
              return handle.stdout.pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.mapError((failure) => new ShellError({ command, message: String(failure) })),
                Stream.concat(exitTail),
              )
            }),
          ),
        )

      return Shell.of({ run, spawnLines })
    }),
  )
}

/** Run a command and succeed with trimmed stdout only when it exits with code 0. */
export const runOk = (
  shell: Context.Service.Shape<typeof Shell>,
  command: string,
  args: ReadonlyArray<string>,
) =>
  shell
    .run(command, args)
    .pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(new ShellError({ command, message: `exit code ${result.exitCode}` })),
      ),
    )
