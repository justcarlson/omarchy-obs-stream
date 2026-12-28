import { Context, Effect, Layer, Option, Predicate, Result, Schema } from "effect"
import { RecoveryStore, type RecoveryError } from "./recovery.ts"
import type { RecoverySnapshot } from "./protocol.ts"
import { runOk, Shell, ShellError } from "./shell.ts"

/** Chat apps muted in PipeWire while Stream Mode is active. */
const CHAT_APP_PATTERN = /slack|discord|signal|telegram|element|thunderbird/i

export interface HygieneReport {
  readonly dndActive: boolean
  readonly stayAwakeActive: boolean
  readonly barHidden: boolean
  /** One short message per step that failed. Failures never stop other steps. */
  readonly failures: ReadonlyArray<string>
}

type StepError = ShellError | RecoveryError

const IdleStatus = Schema.fromJsonString(Schema.Struct({ enabled: Schema.Boolean }))
const NightlightStatus = Schema.fromJsonString(
  Schema.Struct({ enabled: Schema.Boolean, temperature: Schema.NullOr(Schema.Finite) }),
)
const SinkInputs = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      index: Schema.Finite,
      mute: Schema.Boolean,
      properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
)

type SnapshotKey = "dnd" | "stayAwake" | "barHidden" | "nightlight"

const dropKey =
  (key: SnapshotKey) =>
  (snapshot: RecoverySnapshot): RecoverySnapshot => {
    const { dnd, stayAwake, barHidden, nightlight, ...rest } = snapshot
    return {
      ...rest,
      ...(key !== "dnd" && dnd !== undefined ? { dnd } : {}),
      ...(key !== "stayAwake" && stayAwake !== undefined ? { stayAwake } : {}),
      ...(key !== "barHidden" && barHidden !== undefined ? { barHidden } : {}),
      ...(key !== "nightlight" && nightlight !== undefined ? { nightlight } : {}),
    }
  }

const setSinkInputs =
  (inputs: ReadonlyArray<{ readonly index: number; readonly app: string }>) =>
  (snapshot: RecoverySnapshot): RecoverySnapshot => {
    const { mutedSinkInputs: _previous, ...rest } = snapshot
    return inputs.length === 0 ? rest : { ...rest, mutedSinkInputs: inputs }
  }

const appNameOf = (properties: Readonly<Record<string, unknown>> | undefined): string => {
  const name = properties?.["application.name"]
  const binary = properties?.["application.process.binary"]
  return [name, binary].filter(Predicate.isString).join(" ")
}

/**
 * Quiet the desktop while streaming (Do Not Disturb, stay-awake, night light,
 * chat audio) and put every setting back afterwards. Each change is recorded
 * in the recovery snapshot before it is made.
 */
export interface HygieneOptions {
  readonly dnd: boolean
  readonly stayAwake: boolean
  readonly hideBar: boolean
  readonly disableNightlight: boolean
  readonly muteChatAudio: boolean
}

export class Hygiene extends Context.Service<
  Hygiene,
  {
    readonly enter: (options: HygieneOptions) => Effect.Effect<HygieneReport>
    readonly exit: Effect.Effect<HygieneReport>
  }
>()("omarchy-obs-stream/Hygiene") {
  static readonly layer = Layer.effect(
    Hygiene,
    Effect.gen(function* () {
      const shell = yield* Shell
      const store = yield* RecoveryStore

      const probeDnd = runOk(shell, "omarchy-shell", ["notifications", "isDnd"]).pipe(
        Effect.map((out) => out === "on"),
      )
      const probeStayAwake = runOk(shell, "omarchy-toggle-idle", ["--status"]).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(IdleStatus)),
        Effect.map((status) => status.enabled),
      )
      const probeBarHidden = shell
        .run("omarchy-toggle-enabled", ["bar-off"])
        .pipe(Effect.map((result) => result.exitCode === 0))
      const probeNightlight = runOk(shell, "omarchy-toggle-nightlight", ["--status"]).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(NightlightStatus)),
      )
      const listSinkInputs = runOk(shell, "pactl", ["-f", "json", "list", "sink-inputs"]).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SinkInputs)),
      )

      const step = (label: string, effect: Effect.Effect<void, unknown>) =>
        effect.pipe(
          Effect.as<ReadonlyArray<string>>([]),
          Effect.catch((failure) =>
            Effect.succeed<ReadonlyArray<string>>([
              `${label}: ${Predicate.hasProperty(failure, "message") ? String(failure.message) : String(failure)}`,
            ]),
          ),
        )

      const hasEntry = (key: SnapshotKey) =>
        store.load.pipe(Effect.map((loaded) => Option.isSome(loaded) && loaded.value[key] !== undefined))

      // --- enter ---------------------------------------------------------

      const enterDnd = step(
        "dnd",
        Effect.gen(function* () {
          const ours = yield* hasEntry("dnd")
          if (!ours) {
            const alreadyOn = yield* probeDnd
            if (!alreadyOn) {
              yield* store.modify((s) => ({ ...s, dnd: { priorOn: false } }))
              yield* runOk(shell, "omarchy-shell", ["notifications", "setDnd", "on"]).pipe(
                Effect.tapError(() => store.modify(dropKey("dnd")).pipe(Effect.ignore)),
              )
            }
          } else {
            yield* runOk(shell, "omarchy-shell", ["notifications", "setDnd", "on"])
          }
          // Clear any already-visible notification toasts so nothing lingers on stream.
          yield* runOk(shell, "omarchy-shell", ["notifications", "dismissAll"]).pipe(Effect.ignore)
        }),
      )

      const enterBar = step(
        "bar",
        Effect.gen(function* () {
          const ours = yield* hasEntry("barHidden")
          if (!ours) {
            if (yield* probeBarHidden) return
            yield* store.modify((s) => ({ ...s, barHidden: { priorHidden: false } }))
          }
          yield* runOk(shell, "omarchy-toggle-bar", ["on"]).pipe(
            Effect.tapError(() =>
              ours ? Effect.void : store.modify(dropKey("barHidden")).pipe(Effect.ignore),
            ),
          )
        }),
      )

      const enterStayAwake = step(
        "stay-awake",
        Effect.gen(function* () {
          const ours = yield* hasEntry("stayAwake")
          if (!ours) {
            if (yield* probeStayAwake) return
            yield* store.modify((s) => ({ ...s, stayAwake: { priorActive: false } }))
          }
          yield* runOk(shell, "omarchy-toggle-idle", ["stay-awake"]).pipe(
            Effect.tapError(() =>
              ours ? Effect.void : store.modify(dropKey("stayAwake")).pipe(Effect.ignore),
            ),
          )
        }),
      )

      const enterNightlight = step(
        "nightlight",
        Effect.gen(function* () {
          if (yield* hasEntry("nightlight")) {
            yield* runOk(shell, "hyprctl", ["hyprsunset", "identity"])
            return
          }
          const status = yield* probeNightlight
          if (!status.enabled) return
          yield* store.modify((s) => ({
            ...s,
            nightlight: { priorEnabled: true, temperature: status.temperature },
          }))
          yield* runOk(shell, "hyprctl", ["hyprsunset", "identity"]).pipe(
            Effect.tapError(() => store.modify(dropKey("nightlight")).pipe(Effect.ignore)),
          )
        }),
      )

      const enterChat = step(
        "chat-audio",
        Effect.gen(function* () {
          // `pactl` may be missing or PipeWire may be down: that is a quiet no-op.
          const inputs = yield* listSinkInputs.pipe(Effect.orElseSucceed(() => []))
          const targets = inputs
            .filter((input) => !input.mute && CHAT_APP_PATTERN.test(appNameOf(input.properties)))
            .map((input) => ({ index: input.index, app: appNameOf(input.properties) }))
          if (targets.length === 0) return
          yield* store.modify((s) => {
            const known = new Set((s.mutedSinkInputs ?? []).map((entry) => entry.index))
            return {
              ...s,
              mutedSinkInputs: [...(s.mutedSinkInputs ?? []), ...targets.filter((t) => !known.has(t.index))],
            }
          })
          let failed = ""
          for (const target of targets) {
            const done = yield* Effect.result(
              runOk(shell, "pactl", ["set-sink-input-mute", String(target.index), "1"]),
            )
            if (Result.isFailure(done)) failed = done.failure.message
          }
          if (failed !== "") return yield* new ShellError({ command: "pactl", message: failed })
        }),
      )

      // --- exit ----------------------------------------------------------

      const restoring = (label: string, key: SnapshotKey, restore: Effect.Effect<void, StepError>) =>
        step(label, restore.pipe(Effect.andThen(store.modify(dropKey(key)))))

      const exitChat = (entries: ReadonlyArray<{ readonly index: number; readonly app: string }>) =>
        Effect.gen(function* () {
          const listed = yield* Effect.result(listSinkInputs)
          if (Result.isFailure(listed)) return [`chat-audio: ${listed.failure.message}`]
          const remaining: Array<{ readonly index: number; readonly app: string }> = []
          const failures: Array<string> = []
          for (const entry of entries) {
            const live = listed.success.find(
              (input) => input.index === entry.index && appNameOf(input.properties) === entry.app,
            )
            // Stream gone, replaced or already unmuted: nothing left to undo.
            if (live === undefined || !live.mute) continue
            const done = yield* Effect.result(
              runOk(shell, "pactl", ["set-sink-input-mute", String(entry.index), "0"]),
            )
            if (Result.isFailure(done)) {
              remaining.push(entry)
              failures.push(`chat-audio: ${done.failure.message}`)
            }
          }
          const saved = yield* Effect.result(store.modify(setSinkInputs(remaining)))
          if (Result.isFailure(saved)) failures.push(`chat-audio: ${saved.failure.message}`)
          return failures
        })

      const exit = Effect.gen(function* () {
        const loaded = yield* store.load
        const failures: Array<string> = []
        if (Option.isSome(loaded)) {
          const snapshot = loaded.value
          if (snapshot.dnd !== undefined) {
            const dnd = snapshot.dnd
            failures.push(
              ...(yield* restoring(
                "dnd",
                "dnd",
                dnd.priorOn
                  ? Effect.void
                  : runOk(shell, "omarchy-shell", ["notifications", "setDnd", "off"]).pipe(Effect.asVoid),
              )),
            )
          }
          if (snapshot.stayAwake !== undefined) {
            const stay = snapshot.stayAwake
            failures.push(
              ...(yield* restoring(
                "stay-awake",
                "stayAwake",
                stay.priorActive
                  ? Effect.void
                  : runOk(shell, "omarchy-toggle-idle", ["allow-idle"]).pipe(Effect.asVoid),
              )),
            )
          }
          if (snapshot.barHidden !== undefined) {
            const bar = snapshot.barHidden
            failures.push(
              ...(yield* restoring(
                "bar",
                "barHidden",
                bar.priorHidden
                  ? Effect.void
                  : runOk(shell, "omarchy-toggle-bar", ["off"]).pipe(Effect.asVoid),
              )),
            )
          }
          if (snapshot.nightlight !== undefined) {
            const night = snapshot.nightlight
            const restore =
              night.priorEnabled && night.temperature !== null
                ? runOk(shell, "hyprctl", [
                    "hyprsunset",
                    "temperature",
                    String(Math.round(night.temperature)),
                  ]).pipe(Effect.asVoid)
                : Effect.void
            failures.push(...(yield* restoring("nightlight", "nightlight", restore)))
          }
          if (snapshot.mutedSinkInputs !== undefined && snapshot.mutedSinkInputs.length > 0) {
            failures.push(...(yield* exitChat(snapshot.mutedSinkInputs)))
          }
        }
        return failures
      })

      // --- reports -------------------------------------------------------

      // A probe that cannot answer reports "not active": the panel must not claim a state we cannot confirm.
      const report = (failures: ReadonlyArray<string>): Effect.Effect<HygieneReport> =>
        Effect.gen(function* () {
          const dndActive = yield* probeDnd.pipe(Effect.orElseSucceed(() => false))
          const stayAwakeActive = yield* probeStayAwake.pipe(Effect.orElseSucceed(() => false))
          const barHidden = yield* probeBarHidden.pipe(Effect.orElseSucceed(() => false))
          return { dndActive, stayAwakeActive, barHidden, failures }
        })

      return Hygiene.of({
        enter: ({ dnd, stayAwake, hideBar, disableNightlight, muteChatAudio }) =>
          Effect.gen(function* () {
            const failures = [
              ...(dnd ? yield* enterDnd : []),
              ...(stayAwake ? yield* enterStayAwake : []),
              ...(hideBar ? yield* enterBar : []),
              ...(disableNightlight ? yield* enterNightlight : []),
              ...(muteChatAudio ? yield* enterChat : []),
            ]
            return yield* report(failures)
          }),
        exit: Effect.gen(function* () {
          const failures = yield* exit
          return yield* report(failures)
        }),
      })
    }),
  )
}
