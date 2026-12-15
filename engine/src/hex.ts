/**
 * Observes Hex dictation state from `hex logs -n 0 --follow` and reads
 * `recording_duck_volume` via `hex settings get`. If Hex is not installed or
 * not running, every method degrades quietly with no errors.
 */
import { Context, type Duration, Effect, Layer, Option, Schedule, Schema, Stream } from "effect"
import { Shell } from "./shell.ts"

export const DEFAULT_DUCK_VOLUME = 0.2
const DEFAULT_RETRY_DELAY: Duration.Input = "5 seconds"

export type HexDictationEvent = { readonly kind: "dictating" } | { readonly kind: "idle" }

const HexLogLine = Schema.Struct({
  kind: Schema.String,
  state: Schema.optionalKey(Schema.String),
  phase: Schema.optionalKey(Schema.String),
})
const decodeLogLine = Schema.decodeUnknownOption(Schema.fromJsonString(HexLogLine))

const HexSettingsReply = Schema.Struct({
  settings: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      value: Schema.Unknown,
    }),
  ),
})
const decodeSettingsReply = Schema.decodeUnknownOption(Schema.fromJsonString(HexSettingsReply))

/** Clamp a candidate duck factor to `[0, 1]`, or `None` if it is not a finite number in range. */
export const parseDuckVolume = (value: unknown): Option.Option<number> =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? Option.some(value)
    : Option.none()

/**
 * Map one line from Hex's `live.ndjson` event log to a dictation transition.
 * `state: "dictating"` and `dictation: "started"` begin ducking; any other
 * state, dictation phase, or `session_started` ends it.
 */
export const classifyHexLogLine = (line: string): Option.Option<HexDictationEvent> => {
  const parsed = decodeLogLine(line)
  if (Option.isNone(parsed)) return Option.none()
  const entry = parsed.value
  if (entry.kind === "state" && entry.state !== undefined) {
    return Option.some({ kind: entry.state === "dictating" ? "dictating" : "idle" })
  }
  if (entry.kind === "dictation" && entry.phase !== undefined) {
    return Option.some({ kind: entry.phase === "started" ? "dictating" : "idle" })
  }
  if (entry.kind === "session_started") {
    return Option.some({ kind: "idle" })
  }
  return Option.none()
}

export interface HexOptions {
  /** Wait between re-attaching `hex logs --follow` if the child process exits. */
  readonly retryDelay?: Duration.Input | undefined
}

export class Hex extends Context.Service<
  Hex,
  {
    /** Deduplicated dictation transitions. Ends silently when Hex is not installed. */
    readonly dictationEvents: Stream.Stream<HexDictationEvent>
    /** Read Hex's `recording_duck_volume` (0–1), or `None` when Hex is unavailable. */
    readonly readDuckVolume: Effect.Effect<Option.Option<number>>
  }
>()("omarchy-obs-stream/Hex") {
  static readonly layer = (options: HexOptions = {}) =>
    Layer.effect(
      Hex,
      Effect.gen(function* () {
        const shell = yield* Shell
        const retryDelay = options.retryDelay ?? DEFAULT_RETRY_DELAY

        const readDuckVolume = shell.run("hex", ["settings", "get", "recording_duck_volume", "--json"]).pipe(
          Effect.map((result) => {
            if (result.exitCode !== 0) return Option.none<number>()
            const decoded = decodeSettingsReply(result.stdout)
            if (Option.isNone(decoded)) return Option.none<number>()
            const setting = decoded.value.settings.find((entry) => entry.key === "recording_duck_volume")
            return setting === undefined ? Option.none<number>() : parseDuckVolume(setting.value)
          }),
          Effect.orElseSucceed(() => Option.none<number>()),
        )

        const followOnce = shell.spawnLines("hex", ["logs", "-n", "0", "--follow"]).pipe(
          Stream.flatMap((line) =>
            Option.match(classifyHexLogLine(line), {
              onNone: () => Stream.empty,
              onSome: Stream.succeed,
            }),
          ),
          // If `hex logs` exits mid-dictation, emit `idle` so OBS is never left ducked.
          Stream.concat(Stream.succeed<HexDictationEvent>({ kind: "idle" })),
        )

        const dictationEvents = followOnce.pipe(
          Stream.repeat(Schedule.spaced(retryDelay)),
          // `ShellError` means `hex` is missing or cannot spawn: leave the feature quietly off.
          Stream.catch(() => Stream.empty),
          Stream.changesWith((a, b) => a.kind === b.kind),
        )

        return Hex.of({ dictationEvents, readDuckVolume })
      }),
    )
}
