/**
 * OBS WebSocket v5 client. It is a straight port of `bin/obs-bridge.py`:
 * same commands, same messages, same state fields.
 */
import { createHash } from "node:crypto"
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { Paths } from "./paths.ts"
import {
  decodeObsConfig,
  decodeObsEnvelope,
  type ActionMessage,
  type InboundCommand,
  type ObsState,
} from "./protocol.ts"
import { cleanStr, compactTimecode, isHelperScene } from "./text.ts"

// --- Constants (same as the Python bridge) ----------------------------------

const MAX_SCENES = 64
/** General | Scenes | Inputs | Outputs | SceneItems */
const EVENT_SUBSCRIPTIONS = 1 | 4 | 8 | 64 | 128
const MIC_KINDS = [
  "pulse_input_capture",
  "alsa_input_capture",
  "pipewire_input_capture",
  "jack_output_capture",
]
const DESKTOP_KINDS = ["pulse_output_capture", "pipewire_output_capture"]
const RECONNECT_MS = 5000
const POLL_MS = 1000
const REQUEST_TIMEOUT = "3 seconds"

export class ObsSocketError extends Schema.TaggedError<ObsSocketError, { readonly brand: unique symbol }>()(
  "ObsSocketError",
  { message: Schema.String },
) {}

/** OBS answered, but said no (or the command was bad). The connection is fine. */
export class ObsRequestError extends Schema.TaggedError<ObsRequestError, { readonly brand: unique symbol }>()(
  "ObsRequestError",
  { message: Schema.String },
) {}

export type ActionResult = Omit<ActionMessage, "type">

export interface ObsOptions {
  /** OBS input names. Empty or missing means auto-detect. */
  readonly micInput?: string | undefined
  readonly desktopInput?: string | undefined
  readonly lowerThirdSource: string
}

export interface PanicResult {
  readonly ok: boolean
  readonly message: string
}

export interface DesktopVolume {
  readonly inputName: string
  readonly volumeMul: number
}

/**
 * Outcome of `setDesktopVolume`:
 * - `"applied"`: OBS confirmed the request.
 * - `"rejected"`: OBS was not connected or explicitly refused the request (volume unchanged).
 * - `"uncertain"`: the socket dropped or timed out after sending (OBS may have applied it).
 */
export type SetVolumeResult = "applied" | "rejected" | "uncertain"

export const emptyObsState = (error = ""): ObsState => ({
  connected: false,
  streaming: false,
  streamReconnecting: false,
  streamTimecode: "00:00",
  streamSkippedFrames: 0,
  streamCongestion: 0,
  recording: false,
  recordPaused: false,
  recordTimecode: "00:00",
  currentScene: "",
  scenes: [],
  micMuted: false,
  micAvailable: false,
  desktopMuted: false,
  desktopAvailable: false,
  lowerThirdAvailable: false,
  lowerThirdVisible: false,
  lowerThirdName: "",
  lowerThirdRole: "",
  lowerThirdHold: 8,
  chapterCount: 0,
  lastChapter: "",
  error,
})

// --- Response shapes (lenient: every field may be missing) -------------------

const SceneListData = Schema.Struct({
  currentProgramSceneName: Schema.optionalKey(Schema.String),
  scenes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        sceneName: Schema.optionalKey(Schema.String),
        sceneIndex: Schema.optionalKey(Schema.Finite),
      }),
    ),
  ),
})
const InputListData = Schema.Struct({
  inputs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        inputName: Schema.optionalKey(Schema.String),
        inputKind: Schema.optionalKey(Schema.String),
        unversionedInputKind: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
})
const SceneItemListData = Schema.Struct({
  sceneItems: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        sourceName: Schema.optionalKey(Schema.String),
        sceneItemId: Schema.optionalKey(Schema.Finite),
        sceneItemEnabled: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})
const InputSettingsData = Schema.Struct({
  inputSettings: Schema.optionalKey(Schema.Struct({ url: Schema.optionalKey(Schema.String) })),
})
const OutputStatusData = Schema.Struct({
  outputActive: Schema.optionalKey(Schema.Boolean),
  outputReconnecting: Schema.optionalKey(Schema.Boolean),
  outputPaused: Schema.optionalKey(Schema.Boolean),
  outputTimecode: Schema.optionalKey(Schema.String),
  outputSkippedFrames: Schema.optionalKey(Schema.Finite),
  outputCongestion: Schema.optionalKey(Schema.Finite),
})
const ToggleData = Schema.Struct({
  inputMuted: Schema.optionalKey(Schema.Boolean),
  outputActive: Schema.optionalKey(Schema.Boolean),
  outputPaused: Schema.optionalKey(Schema.Boolean),
})
const MuteData = Schema.Struct({ inputMuted: Schema.optionalKey(Schema.Boolean) })
const VolumeData = Schema.Struct({ inputVolumeMul: Schema.optionalKey(Schema.Finite) })
const EventBody = Schema.Struct({
  eventType: Schema.String,
  eventData: Schema.optionalKey(
    Schema.Struct({
      inputName: Schema.optionalKey(Schema.String),
      inputMuted: Schema.optionalKey(Schema.Boolean),
      inputVolumeMul: Schema.optionalKey(Schema.Finite),
      sceneName: Schema.optionalKey(Schema.String),
      outputActive: Schema.optionalKey(Schema.Boolean),
      outputState: Schema.optionalKey(Schema.String),
      sceneItemId: Schema.optionalKey(Schema.Finite),
      sceneItemEnabled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})
type EventData = NonNullable<(typeof EventBody.Type)["eventData"]>
const ResponseBody = Schema.Struct({
  requestId: Schema.String,
  requestStatus: Schema.Struct({
    result: Schema.Boolean,
    code: Schema.optionalKey(Schema.Finite),
    comment: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  responseData: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
const HelloBody = Schema.Struct({
  authentication: Schema.optionalKey(
    Schema.Struct({ salt: Schema.optionalKey(Schema.String), challenge: Schema.optionalKey(Schema.String) }),
  ),
})

const decodeSceneList = Schema.decodeUnknownOption(SceneListData)
const decodeInputList = Schema.decodeUnknownOption(InputListData)
const decodeSceneItems = Schema.decodeUnknownOption(SceneItemListData)
const decodeInputSettings = Schema.decodeUnknownOption(InputSettingsData)
const decodeOutputStatus = Schema.decodeUnknownOption(OutputStatusData)
const noScenes: typeof SceneListData.Type = {}
const noOutput: typeof OutputStatusData.Type = {}
const decodeToggle = Schema.decodeUnknownOption(ToggleData)
const decodeMute = Schema.decodeUnknownOption(MuteData)
const decodeVolume = Schema.decodeUnknownOption(VolumeData)
const decodeEventBody = Schema.decodeUnknownOption(EventBody)
const decodeResponseBody = Schema.decodeUnknownOption(ResponseBody)
const decodeHello = Schema.decodeUnknownOption(HelloBody)

// --- Helpers ----------------------------------------------------------------

const sha256Base64 = (text: string): string => createHash("sha256").update(text, "utf8").digest("base64")

/** `base64(sha256(base64(sha256(password + salt)) + challenge))` */
export const makeAuthToken = (password: string, salt: string, challenge: string): string =>
  sha256Base64(sha256Base64(password + salt) + challenge)

/** Percent-encode like Python's `urllib.parse.quote(value, safe="")`. */
const pyQuote = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** A hold time in seconds from 1 to 60, or `undefined` for anything else. */
const parseHold = (value: unknown): number | undefined => {
  const hold =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN
  return hold >= 1 && hold <= 60 ? hold : undefined
}

const trimEdges = (text: string): string => text.replace(/^[: ]+|[: ]+$/g, "")

type InternalEvent =
  | { readonly kind: "event"; readonly generation: number; readonly type: string; readonly data: EventData }
  | { readonly kind: "closed"; readonly generation: number }

interface ObsResponse {
  readonly data: Record<string, unknown>
}

interface Connection {
  readonly generation: number
  readonly ws: WebSocket
  readonly scope: Scope.Closeable
  readonly pending: Map<string, Deferred.Deferred<ObsResponse, ObsRequestError | ObsSocketError>>
}

interface WsConfig {
  readonly host: string
  readonly port: number
  readonly password: string
  readonly enabled: boolean
}

const DEFAULT_WS_CONFIG: WsConfig = { host: "127.0.0.1", port: 4455, password: "", enabled: true }

const requestFailed = (type: string, code: number | undefined, comment: string) =>
  new ObsRequestError({ message: trimEdges(`${type} failed (${code ?? ""}): ${cleanStr(comment, 120)}`) })

/** Open a WebSocket. Interrupting the effect closes the half-open socket. */
const openSocket = (url: string) =>
  Effect.callback<WebSocket, ObsSocketError>((resume) => {
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch (error) {
      resume(Effect.fail(new ObsSocketError({ message: String(error) })))
      return
    }
    ws.onopen = () => resume(Effect.succeed(ws))
    ws.onerror = () => resume(Effect.fail(new ObsSocketError({ message: "Cannot reach OBS WebSocket" })))
    ws.onclose = () => resume(Effect.fail(new ObsSocketError({ message: "Cannot reach OBS WebSocket" })))
    return Effect.sync(() => {
      ws.onopen = null
      ws.onerror = null
      ws.onclose = null
      ws.close()
    })
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.mapError((error) =>
      error._tag === "ObsSocketError"
        ? error
        : new ObsSocketError({ message: "Timed out connecting to OBS" }),
    ),
  )

/**
 * OBS connection and the commands the panel can send. All work runs under one
 * lock, so a command, an OBS event and a status poll never interleave.
 */
export class Obs extends Context.Service<
  Obs,
  {
    /** Current state. */
    readonly state: Effect.Effect<ObsState>
    /** A new value whenever the state changes. */
    readonly changes: Stream.Stream<ObsState>
    /** Try to connect now. */
    readonly start: Effect.Effect<void>
    /** Reconnect, auto-hide and status polling. Never ends: fork it in a scope. */
    readonly maintain: Effect.Effect<never>
    /** Run a panel command. `None` means the command has no reply. */
    readonly command: (cmd: InboundCommand) => Effect.Effect<Option.Option<ActionResult>>
    /** Switch to the panic scene and mute the mic in OBS. */
    readonly panicEngage: (scene: string) => Effect.Effect<PanicResult>
    /** Put back the scene and mic state from before panic. */
    readonly panicRestore: (prior: {
      readonly scene: string
      readonly micMuted: boolean
    }) => Effect.Effect<PanicResult>
    /** Read the OBS desktop audio input's name and linear volume multiplier. `None` when unreachable. */
    readonly getDesktopVolume: (inputName?: string) => Effect.Effect<Option.Option<DesktopVolume>>
    /** Set the OBS desktop audio input's linear volume multiplier. */
    readonly setDesktopVolume: (volumeMul: number, inputName?: string) => Effect.Effect<SetVolumeResult>
    /** Stream of `InputVolumeChanged` events from OBS. */
    readonly volumeChanges: Stream.Stream<DesktopVolume>
    /** Connect once, read the state and close. For `--status`. */
    readonly snapshotOnce: Effect.Effect<ObsState>
  }
>()("omarchy-obs-stream/Obs") {
  static readonly layer = (options: ObsOptions) =>
    Layer.effect(
      Obs,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Paths
        const lock = Semaphore.makeUnsafe(1)
        const pubsub = yield* PubSub.unbounded<ObsState>()
        const volumePubSub = yield* PubSub.unbounded<DesktopVolume>()
        const events = yield* Queue.unbounded<InternalEvent>()

        // --- Mutable client state. Only code holding `lock` changes it. -----
        let state = emptyObsState()
        let lastPublished = ""
        let conn: Connection | undefined
        let generation = 0
        let micInput = ""
        let desktopInput = ""
        let lowerThirdItemId: number | undefined
        let lowerThirdUrlBase = ""
        let autoHide: { readonly at: number; readonly scene: string; readonly itemId: number } | undefined
        let panelOpen = false
        let lastReconnectTry = Number.NEGATIVE_INFINITY
        let lastStatusPoll = 0

        const configuredMic = cleanStr(options.micInput ?? "", 120)
        const configuredDesktop = cleanStr(options.desktopInput ?? "", 120)
        const lowerThirdSource = options.lowerThirdSource

        const set = (patch: Partial<ObsState>) => {
          state = { ...state, ...patch }
        }

        const publish = () => {
          const json = JSON.stringify(state)
          if (json === lastPublished) return
          lastPublished = json
          PubSub.publishUnsafe(pubsub, state)
        }

        // --- Config ---------------------------------------------------------

        const loadWsConfig: Effect.Effect<WsConfig> = Effect.gen(function* () {
          for (const path of paths.obsConfigCandidates) {
            const text = yield* fs.readFileString(path).pipe(Effect.option)
            if (Option.isNone(text)) continue
            const decoded = yield* decodeObsConfig(text.value).pipe(Effect.option)
            if (Option.isNone(decoded)) continue
            const cfg = decoded.value
            const port = cfg.server_port
            return {
              host:
                cfg.server_host !== undefined && cfg.server_host !== null && cfg.server_host !== ""
                  ? cfg.server_host
                  : "127.0.0.1",
              port: port !== undefined && port !== null && port !== 0 ? Math.trunc(port) : 4455,
              password: cfg.server_password ?? "",
              enabled: cfg.server_enabled ?? true,
            }
          }
          return DEFAULT_WS_CONFIG
        })

        // --- Requests -------------------------------------------------------

        const failPending = (c: Connection, message: string) => {
          for (const deferred of c.pending.values()) {
            Deferred.doneUnsafe(deferred, Exit.fail(new ObsSocketError({ message })))
          }
          c.pending.clear()
        }

        const request = (
          type: string,
          data?: Record<string, unknown>,
        ): Effect.Effect<Record<string, unknown>, ObsSocketError | ObsRequestError> =>
          Effect.suspend(() => {
            const c = conn
            if (c === undefined) return Effect.fail(new ObsSocketError({ message: "OBS not connected" }))
            const id = crypto.randomUUID()
            const deferred = Deferred.makeUnsafe<ObsResponse, ObsRequestError | ObsSocketError>()
            c.pending.set(id, deferred)
            return Effect.try({
              try: () =>
                c.ws.send(
                  JSON.stringify({
                    op: 6,
                    d: {
                      requestType: type,
                      requestId: id,
                      ...(data !== undefined ? { requestData: data } : {}),
                    },
                  }),
                ),
              catch: () => new ObsSocketError({ message: "OBS not connected" }),
            }).pipe(
              Effect.andThen(
                Deferred.await(deferred).pipe(
                  Effect.timeoutOrElse({
                    duration: REQUEST_TIMEOUT,
                    orElse: () => Effect.fail(new ObsSocketError({ message: `Timeout waiting for ${type}` })),
                  }),
                ),
              ),
              Effect.map((response) => response.data),
              Effect.ensuring(Effect.sync(() => c.pending.delete(id))),
            )
          })

        // --- Disconnect -----------------------------------------------------

        const disconnect = (error: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            const old = conn
            conn = undefined
            lowerThirdItemId = undefined
            autoHide = undefined
            if (old !== undefined) {
              failPending(old, "OBS disconnected")
              yield* Scope.close(old.scope, Exit.void)
            }
            const wasConnected = state.connected
            const oldError = state.error
            state = emptyObsState(cleanStr(error, 120))
            if (wasConnected || oldError !== state.error) publish()
          })

        // --- Sync -----------------------------------------------------------

        const parseScenes = (data: Record<string, unknown>) => {
          const parsed = Option.getOrElse(decodeSceneList(data), () => noScenes)
          const current = cleanStr(parsed.currentProgramSceneName ?? "")
          const ordered = [...(parsed.scenes ?? [])].sort((a, b) => (a.sceneIndex ?? 0) - (b.sceneIndex ?? 0))
          const scenes: Array<string> = []
          for (const scene of ordered) {
            const name = cleanStr(scene.sceneName ?? "")
            if (name === "" || isHelperScene(name)) continue
            scenes.push(name)
            if (scenes.length >= MAX_SCENES) break
          }
          if (current !== "" && !scenes.includes(current) && !isHelperScene(current)) scenes.unshift(current)
          set({ currentScene: current, scenes })
        }

        const syncLowerThirdForScene = (sceneName: string) =>
          Effect.gen(function* () {
            lowerThirdItemId = undefined
            set({ lowerThirdAvailable: false, lowerThirdVisible: false })
            if (sceneName === "") return
            const data = yield* request("GetSceneItemList", { sceneName })
            const items = Option.getOrUndefined(decodeSceneItems(data))?.sceneItems ?? []
            const item = items.find((it) => it.sourceName === lowerThirdSource)
            if (item !== undefined && item.sceneItemId !== undefined) {
              lowerThirdItemId = item.sceneItemId
              set({ lowerThirdAvailable: true, lowerThirdVisible: item.sceneItemEnabled === true })
            }
          }).pipe(Effect.ignore)

        const syncLowerThirdSettings = Effect.gen(function* () {
          const data = yield* request("GetInputSettings", { inputName: lowerThirdSource })
          const url = Option.getOrUndefined(decodeInputSettings(data))?.inputSettings?.url ?? ""
          if (url === "") return
          const parsed = URL.parse(url)
          if (parsed === null) return
          lowerThirdUrlBase = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
          const name = parsed.searchParams.get("name")
          const role = parsed.searchParams.get("role")
          const hold = parsed.searchParams.get("hold")
          if (name !== null) set({ lowerThirdName: cleanStr(name, 80) })
          if (role !== null) set({ lowerThirdRole: cleanStr(role, 100) })
          const parsedHold = hold === null ? undefined : parseHold(hold)
          if (parsedHold !== undefined) set({ lowerThirdHold: parsedHold })
        }).pipe(Effect.ignore)

        const syncOutputStatus = Effect.gen(function* () {
          const stream = Option.getOrElse(
            decodeOutputStatus(yield* request("GetStreamStatus")),
            () => noOutput,
          )
          set({
            streaming: stream.outputActive === true,
            streamReconnecting: stream.outputReconnecting === true,
            streamTimecode: compactTimecode(stream.outputTimecode),
            streamSkippedFrames: Math.trunc(stream.outputSkippedFrames ?? 0),
            streamCongestion: Math.round((stream.outputCongestion ?? 0) * 1000) / 1000,
          })
          const record = Option.getOrElse(
            decodeOutputStatus(yield* request("GetRecordStatus")),
            () => noOutput,
          )
          const wasRecording = state.recording
          set({
            recording: record.outputActive === true,
            recordPaused: record.outputPaused === true,
            recordTimecode: compactTimecode(record.outputTimecode),
          })
          if (wasRecording && !state.recording) set({ chapterCount: 0, lastChapter: "" })
        })

        const resolveAudioInputs = Effect.gen(function* () {
          const data = yield* request("GetInputList").pipe(
            Effect.orElseSucceed((): Record<string, unknown> => ({})),
          )
          const inputs = Option.getOrUndefined(decodeInputList(data))?.inputs ?? []
          const names = inputs.map((input) => cleanStr(input.inputName ?? "", 120))
          const pick = (
            candidates: ReadonlyArray<string>,
            kinds: ReadonlyArray<string>,
            fallback: string,
          ) => {
            const byName = candidates.find((name) => names.includes(name))
            if (byName !== undefined) return byName
            const byKind = inputs.find((input) =>
              kinds.includes(input.unversionedInputKind ?? input.inputKind ?? ""),
            )
            return byKind !== undefined && cleanStr(byKind.inputName ?? "", 120) !== ""
              ? cleanStr(byKind.inputName ?? "", 120)
              : fallback
          }
          micInput =
            configuredMic !== "" ? configuredMic : pick(["Mic", "Mic/Aux", "Microphone"], MIC_KINDS, "Mic")
          desktopInput =
            configuredDesktop !== ""
              ? configuredDesktop
              : pick(["Desktop Audio", "Desktop Audio 2"], DESKTOP_KINDS, "Desktop Audio")
        })

        const syncFullState = Effect.gen(function* () {
          parseScenes(yield* request("GetSceneList"))
          yield* syncOutputStatus
          yield* resolveAudioInputs

          const mic = yield* request("GetInputMute", { inputName: micInput }).pipe(Effect.option)
          if (Option.isSome(mic)) {
            set({
              micAvailable: true,
              micMuted: Option.getOrUndefined(decodeMute(mic.value))?.inputMuted === true,
            })
          } else {
            set({ micAvailable: false })
          }
          const desktop = yield* request("GetInputMute", { inputName: desktopInput }).pipe(Effect.option)
          if (Option.isSome(desktop)) {
            set({
              desktopAvailable: true,
              desktopMuted: Option.getOrUndefined(decodeMute(desktop.value))?.inputMuted === true,
            })
          } else {
            set({ desktopAvailable: false })
          }

          yield* syncLowerThirdForScene(state.currentScene)
          yield* syncLowerThirdSettings
          lastStatusPoll = yield* Clock.currentTimeMillis
        })

        // --- Connect --------------------------------------------------------

        const connectAndIdentify: Effect.Effect<boolean, ObsSocketError | ObsRequestError> = Effect.gen(
          function* () {
            const cfg = yield* loadWsConfig
            if (!cfg.enabled) {
              state = emptyObsState("OBS WebSocket server disabled in OBS settings")
              return false
            }
            const ws = yield* openSocket(`ws://${cfg.host}:${cfg.port}`)
            const myGeneration = ++generation
            const inbox = yield* Queue.unbounded<string | null>()
            const scope = yield* Scope.make()
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                ws.onmessage = null
                ws.onclose = null
                ws.onerror = null
                ws.close()
              }),
            )
            ws.onmessage = (message) => {
              if (typeof message.data === "string") Queue.offerUnsafe(inbox, message.data)
            }
            ws.onclose = () => Queue.offerUnsafe(inbox, null)
            ws.onerror = () => Queue.offerUnsafe(inbox, null)

            const nextEnvelope = Queue.take(inbox).pipe(
              Effect.flatMap((raw) =>
                raw === null
                  ? Effect.fail(new ObsSocketError({ message: "OBS closed the connection" }))
                  : Effect.succeed(decodeObsEnvelope(raw)),
              ),
            )

            const handshake = Effect.gen(function* () {
              const hello = yield* nextEnvelope.pipe(
                Effect.timeoutOrElse({
                  duration: "3 seconds",
                  orElse: () => Effect.fail(new ObsSocketError({ message: "Did not receive OBS Hello" })),
                }),
              )
              if (Option.isNone(hello) || hello.value.op !== 0) {
                return yield* new ObsSocketError({ message: "Did not receive OBS Hello" })
              }
              const authentication = Option.getOrUndefined(decodeHello(hello.value.d ?? {}))?.authentication
              ws.send(
                JSON.stringify({
                  op: 1,
                  d: {
                    rpcVersion: 1,
                    eventSubscriptions: EVENT_SUBSCRIPTIONS,
                    ...(authentication !== undefined &&
                    (authentication.salt ?? "") + (authentication.challenge ?? "") !== ""
                      ? {
                          authentication: makeAuthToken(
                            cfg.password,
                            authentication.salt ?? "",
                            authentication.challenge ?? "",
                          ),
                        }
                      : {}),
                  },
                }),
              )
              const waitIdentified = Effect.gen(function* () {
                for (;;) {
                  const envelope = yield* nextEnvelope
                  if (Option.isNone(envelope)) continue
                  if (envelope.value.op === 2) return
                  if (envelope.value.op === 5) offerEvent(myGeneration, envelope.value.d)
                }
              })
              yield* waitIdentified.pipe(
                Effect.timeoutOrElse({
                  duration: "3 seconds",
                  orElse: () =>
                    Effect.fail(
                      new ObsSocketError({ message: "OBS WebSocket authentication failed or timed out" }),
                    ),
                }),
              )
            })
            yield* handshake.pipe(Effect.tapError(() => Scope.close(scope, Exit.void)))

            const connection: Connection = { generation: myGeneration, ws, scope, pending: new Map() }
            conn = connection
            yield* readLoop(connection, inbox).pipe(Effect.forkIn(scope))
            set({ connected: true, error: "" })
            yield* syncFullState
            return true
          },
        )

        const offerEvent = (eventGeneration: number, body: unknown) => {
          const decoded = decodeEventBody(body)
          if (Option.isNone(decoded)) return
          Queue.offerUnsafe(events, {
            kind: "event",
            generation: eventGeneration,
            type: decoded.value.eventType,
            data: decoded.value.eventData ?? {},
          })
        }

        /** Routes frames: responses go to the waiting request, events go to the event queue. */
        const readLoop = (connection: Connection, inbox: Queue.Queue<string | null>) =>
          Effect.gen(function* () {
            for (;;) {
              const raw = yield* Queue.take(inbox)
              if (raw === null) {
                failPending(connection, "OBS closed the connection")
                Queue.offerUnsafe(events, { kind: "closed", generation: connection.generation })
                return
              }
              const envelope = decodeObsEnvelope(raw)
              if (Option.isNone(envelope)) continue
              if (envelope.value.op === 5) offerEvent(connection.generation, envelope.value.d)
              if (envelope.value.op === 7) {
                const body = decodeResponseBody(envelope.value.d)
                if (Option.isNone(body)) continue
                const deferred = connection.pending.get(body.value.requestId)
                if (deferred === undefined) continue
                connection.pending.delete(body.value.requestId)
                const status = body.value.requestStatus
                Deferred.doneUnsafe(
                  deferred,
                  status.result
                    ? Exit.succeed({ data: body.value.responseData ?? {} })
                    : Exit.fail(requestFailed("Request", status.code, status.comment ?? "")),
                )
              }
            }
          })

        const tryConnect = (force: boolean): Effect.Effect<boolean> =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            if (!force && now - lastReconnectTry < RECONNECT_MS) return false
            lastReconnectTry = now
            const result = yield* Effect.result(connectAndIdentify)
            if (result._tag === "Failure") {
              yield* disconnect("")
              return false
            }
            publish()
            return result.success
          })

        // --- Events ---------------------------------------------------------

        const handleEvent = (type: string, ed: EventData): Effect.Effect<void> =>
          Effect.gen(function* () {
            switch (type) {
              case "ExitStarted":
                yield* disconnect("")
                return
              case "InputMuteStateChanged": {
                const muted = ed.inputMuted === true
                if (ed.inputName === micInput) set({ micAvailable: true, micMuted: muted })
                else if (ed.inputName === desktopInput) set({ desktopAvailable: true, desktopMuted: muted })
                else return
                break
              }
              case "InputVolumeChanged": {
                if (ed.inputName !== undefined && ed.inputVolumeMul !== undefined) {
                  PubSub.publishUnsafe(volumePubSub, {
                    inputName: ed.inputName,
                    volumeMul: ed.inputVolumeMul,
                  })
                }
                return
              }
              case "CurrentProgramSceneChanged": {
                const scene = cleanStr(ed.sceneName ?? "")
                set({ currentScene: scene })
                yield* syncLowerThirdForScene(scene)
                break
              }
              case "SceneListChanged": {
                const refreshed = yield* request("GetSceneList").pipe(Effect.option)
                if (Option.isNone(refreshed)) return
                parseScenes(refreshed.value)
                break
              }
              case "StreamStateChanged": {
                const active = ed.outputActive === true
                set({ streaming: active, streamReconnecting: (ed.outputState ?? "").includes("RECONNECT") })
                if (!active) set({ streamTimecode: "00:00", streamSkippedFrames: 0, streamCongestion: 0 })
                break
              }
              case "RecordStateChanged": {
                const wasRecording = state.recording
                set({
                  recording: ed.outputActive === true,
                  recordPaused: (ed.outputState ?? "").includes("PAUSED"),
                })
                if (wasRecording && !state.recording) {
                  set({ recordTimecode: "00:00", chapterCount: 0, lastChapter: "" })
                }
                break
              }
              case "SceneItemEnableStateChanged": {
                if (
                  ed.sceneName === state.currentScene &&
                  lowerThirdItemId !== undefined &&
                  ed.sceneItemId === lowerThirdItemId
                ) {
                  set({ lowerThirdVisible: ed.sceneItemEnabled === true })
                } else return
                break
              }
              default:
                return
            }
            publish()
          })

        const processEvents = Effect.forever(
          Queue.take(events).pipe(
            Effect.flatMap((event) =>
              lock.withPermits(1)(
                Effect.suspend(() => {
                  if (event.generation !== generation || conn === undefined) return Effect.void
                  return event.kind === "closed" ? disconnect("") : handleEvent(event.type, event.data)
                }),
              ),
            ),
          ),
        )
        yield* processEvents.pipe(Effect.forkScoped)

        // --- Commands -------------------------------------------------------

        const setLowerThirdEnabled = (scene: string, itemId: number, enabled: boolean) =>
          request("SetSceneItemEnabled", { sceneName: scene, sceneItemId: itemId, sceneItemEnabled: enabled })

        interface Done {
          readonly message: string
          readonly data?: Record<string, unknown>
        }

        const runCommand = (
          action: string,
          cmd: InboundCommand,
        ): Effect.Effect<Option.Option<Done>, ObsSocketError | ObsRequestError> =>
          Effect.gen(function* () {
            switch (action) {
              case "toggle_mic": {
                const res = Option.getOrUndefined(
                  decodeToggle(yield* request("ToggleInputMute", { inputName: micInput })),
                )
                const muted = res?.inputMuted === true
                set({ micAvailable: true, micMuted: muted })
                publish()
                return Option.some({ message: muted ? "muted" : "live", data: { micMuted: muted } })
              }
              case "set_mic_mute": {
                const muted = cmd.muted ?? true
                yield* request("SetInputMute", { inputName: micInput, inputMuted: muted })
                set({ micAvailable: true, micMuted: muted })
                publish()
                return Option.some({ message: muted ? "muted" : "live", data: { micMuted: muted } })
              }
              case "toggle_desktop_mute": {
                const res = Option.getOrUndefined(
                  decodeToggle(yield* request("ToggleInputMute", { inputName: desktopInput })),
                )
                const muted = res?.inputMuted === true
                set({ desktopAvailable: true, desktopMuted: muted })
                publish()
                return Option.some({ message: muted ? "muted" : "live", data: { desktopMuted: muted } })
              }
              case "switch_scene": {
                const target = cleanStr(cmd.sceneName ?? "")
                if (target === "") return yield* new ObsRequestError({ message: "No scene specified" })
                yield* request("SetCurrentProgramScene", { sceneName: target })
                set({ currentScene: target })
                yield* syncLowerThirdForScene(target)
                publish()
                return Option.some({ message: target, data: { sceneName: target } })
              }
              case "cycle_scene": {
                const scenes = state.scenes
                if (scenes.length === 0) return yield* new ObsRequestError({ message: "No scenes available" })
                const direction = (cmd.direction ?? 1) >= 0 ? 1 : -1
                const index = scenes.indexOf(state.currentScene)
                const next =
                  scenes[(((index + direction) % scenes.length) + scenes.length) % scenes.length] ?? ""
                yield* request("SetCurrentProgramScene", { sceneName: next })
                set({ currentScene: next })
                yield* syncLowerThirdForScene(next)
                publish()
                return Option.some({ message: next, data: { sceneName: next } })
              }
              case "toggle_stream": {
                const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleStream")))
                const active = res?.outputActive === true
                set({ streaming: active })
                publish()
                return Option.some({ message: active ? "started" : "stopped", data: { streaming: active } })
              }
              case "toggle_record": {
                const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleRecord")))
                const active = res?.outputActive === true
                set({ recording: active })
                if (!active) set({ recordPaused: false, chapterCount: 0, lastChapter: "" })
                publish()
                return Option.some({ message: active ? "started" : "stopped", data: { recording: active } })
              }
              case "toggle_record_pause": {
                const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleRecordPause")))
                const paused = res?.outputPaused === true
                set({ recordPaused: paused })
                publish()
                return Option.some({ message: paused ? "paused" : "resumed", data: { recordPaused: paused } })
              }
              case "create_chapter": {
                if (!state.recording)
                  return yield* new ObsRequestError({ message: "Not currently recording" })
                const name = cleanStr(cmd.chapterName ?? "", 100)
                yield* request("CreateRecordChapter", name !== "" ? { chapterName: name } : {})
                const count = state.chapterCount + 1
                const label = name !== "" ? name : `Chapter ${count} (${state.recordTimecode})`
                set({ chapterCount: count, lastChapter: label })
                publish()
                return Option.some({ message: label, data: { chapterName: name, label } })
              }
              case "trigger_lower_third": {
                const scene = state.currentScene
                if (lowerThirdItemId === undefined) yield* syncLowerThirdForScene(scene)
                const itemId = lowerThirdItemId
                if (itemId === undefined) {
                  return yield* new ObsRequestError({
                    message: `Current scene has no ${lowerThirdSource} source`,
                  })
                }
                if (
                  lowerThirdUrlBase !== "" &&
                  (cmd.name !== undefined || cmd.role !== undefined || cmd.hold !== undefined)
                ) {
                  const name = cmd.name !== undefined ? cleanStr(cmd.name, 80) : state.lowerThirdName
                  const role = cmd.role !== undefined ? cleanStr(cmd.role, 100) : state.lowerThirdRole
                  const hold =
                    (cmd.hold !== undefined ? parseHold(cmd.hold) : undefined) ?? state.lowerThirdHold
                  const query = `name=${pyQuote(name)}&role=${pyQuote(role)}&hold=${pyQuote(String(hold))}`
                  yield* request("SetInputSettings", {
                    inputName: lowerThirdSource,
                    inputSettings: { url: `${lowerThirdUrlBase}?${query}` },
                    overlay: true,
                  })
                  set({ lowerThirdName: name, lowerThirdRole: role, lowerThirdHold: hold })
                }
                if (state.lowerThirdVisible) {
                  yield* setLowerThirdEnabled(scene, itemId, false)
                  yield* Effect.sleep("120 millis")
                }
                yield* setLowerThirdEnabled(scene, itemId, true)
                set({ lowerThirdVisible: true })
                const now = yield* Clock.currentTimeMillis
                autoHide = { at: now + (state.lowerThirdHold + 1.2) * 1000, scene, itemId }
                publish()
                return Option.some({ message: "shown", data: { visible: true } })
              }
              case "hide_lower_third": {
                const scene = state.currentScene
                if (lowerThirdItemId === undefined) yield* syncLowerThirdForScene(scene)
                if (lowerThirdItemId !== undefined)
                  yield* setLowerThirdEnabled(scene, lowerThirdItemId, false)
                autoHide = undefined
                set({ lowerThirdVisible: false })
                publish()
                return Option.some({ message: "hidden", data: { visible: false } })
              }
              default:
                return Option.none()
            }
          })

        const toActionResult = (action: string, notify: boolean, done: Done): ActionResult => ({
          action: cleanStr(action, 48),
          ok: true,
          message: cleanStr(done.message, 160),
          notify,
          ...(done.data !== undefined ? { data: done.data } : {}),
        })

        const failure = (action: string, notify: boolean, message: string): ActionResult => ({
          action: cleanStr(action, 48),
          ok: false,
          message: cleanStr(message, 160),
          notify,
        })

        const command = (cmd: InboundCommand): Effect.Effect<Option.Option<ActionResult>> =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              const action = cmd.cmd.trim()
              const notify = cmd.notify ?? false

              if (action === "set_panel_open") {
                panelOpen = cmd.open ?? false
                if (panelOpen) {
                  if (conn === undefined) {
                    yield* tryConnect(true)
                  } else {
                    const synced = yield* Effect.result(syncFullState)
                    if (synced._tag === "Failure") yield* disconnect("")
                    else publish()
                  }
                }
                return Option.none<ActionResult>()
              }

              if (action === "refresh") {
                if (conn === undefined) {
                  const ok = yield* tryConnect(true)
                  return Option.some(
                    ok
                      ? toActionResult(action, notify, { message: "" })
                      : failure(action, notify, "OBS not running"),
                  )
                }
                const synced = yield* Effect.result(syncFullState)
                if (synced._tag === "Failure") {
                  yield* disconnect(synced.failure.message)
                  return Option.some(failure(action, notify, synced.failure.message))
                }
                publish()
                return Option.some(toActionResult(action, false, { message: "Refreshed" }))
              }

              if (conn === undefined && !(yield* tryConnect(true))) {
                return Option.some(failure(action, notify, "OBS not running"))
              }

              const result = yield* Effect.result(runCommand(action, cmd))
              if (result._tag === "Success") {
                return Option.some(
                  Option.match(result.success, {
                    onNone: () => failure(action, false, `Unknown command: ${action}`),
                    onSome: (done) => toActionResult(action, notify, done),
                  }),
                )
              }
              if (result.failure._tag === "ObsSocketError") yield* disconnect("")
              return Option.some(failure(action, notify, cleanStr(result.failure.message, 120)))
            }),
          )

        // --- Panic ----------------------------------------------------------

        const withConnection = (run: Effect.Effect<PanicResult, ObsSocketError | ObsRequestError>) =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              if (conn === undefined && !(yield* tryConnect(true))) {
                return { ok: false, message: "OBS not running" } satisfies PanicResult
              }
              const result = yield* Effect.result(run)
              if (result._tag === "Success") return result.success
              if (result.failure._tag === "ObsSocketError") yield* disconnect("")
              return { ok: false, message: cleanStr(result.failure.message, 120) } satisfies PanicResult
            }),
          )

        /** Mute first: the mic is the thing that cannot leak. The scene switch is second. */
        const panicEngage = (scene: string) =>
          withConnection(
            Effect.gen(function* () {
              const problems: Array<string> = []
              if (micInput !== "") {
                const muted = yield* Effect.result(
                  request("SetInputMute", { inputName: micInput, inputMuted: true }),
                )
                if (muted._tag === "Failure") problems.push(muted.failure.message)
                else set({ micAvailable: true, micMuted: true })
              }
              const switched = yield* Effect.result(request("SetCurrentProgramScene", { sceneName: scene }))
              if (switched._tag === "Failure") problems.push(switched.failure.message)
              else {
                set({ currentScene: scene })
                yield* syncLowerThirdForScene(scene)
              }
              publish()
              return problems.length === 0
                ? ({ ok: true, message: scene } satisfies PanicResult)
                : ({ ok: false, message: problems.join("; ") } satisfies PanicResult)
            }),
          )

        const panicRestore = (prior: { readonly scene: string; readonly micMuted: boolean }) =>
          withConnection(
            Effect.gen(function* () {
              const problems: Array<string> = []
              const switched = yield* Effect.result(
                prior.scene === ""
                  ? Effect.void
                  : request("SetCurrentProgramScene", { sceneName: prior.scene }).pipe(Effect.asVoid),
              )
              if (switched._tag === "Failure") problems.push(switched.failure.message)
              else if (prior.scene !== "") {
                set({ currentScene: prior.scene })
                yield* syncLowerThirdForScene(prior.scene)
              }
              if (micInput !== "") {
                const unmuted = yield* Effect.result(
                  request("SetInputMute", { inputName: micInput, inputMuted: prior.micMuted }),
                )
                if (unmuted._tag === "Failure") problems.push(unmuted.failure.message)
                else set({ micAvailable: true, micMuted: prior.micMuted })
              }
              publish()
              return problems.length === 0
                ? ({ ok: true, message: prior.scene } satisfies PanicResult)
                : ({ ok: false, message: problems.join("; ") } satisfies PanicResult)
            }),
          )

        // --- Desktop volume (dictation ducking) -----------------------------

        const getDesktopVolume = (inputName?: string): Effect.Effect<Option.Option<DesktopVolume>> =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              if (conn === undefined) return Option.none<DesktopVolume>()
              const target = inputName ?? desktopInput
              if (target === "") return Option.none<DesktopVolume>()
              const result = yield* Effect.result(request("GetInputVolume", { inputName: target }))
              if (result._tag === "Failure") {
                if (result.failure._tag === "ObsSocketError") yield* disconnect("")
                return Option.none<DesktopVolume>()
              }
              const mul = Option.getOrUndefined(decodeVolume(result.success))?.inputVolumeMul
              return mul === undefined
                ? Option.none<DesktopVolume>()
                : Option.some({ inputName: target, volumeMul: mul })
            }),
          )

        const setDesktopVolume = (volumeMul: number, inputName?: string): Effect.Effect<SetVolumeResult> =>
          lock.withPermits(1)(
            Effect.gen(function* () {
              if (conn === undefined) return "rejected" satisfies SetVolumeResult
              const target = inputName ?? desktopInput
              if (target === "") return "rejected" satisfies SetVolumeResult
              const result = yield* Effect.result(
                request("SetInputVolume", { inputName: target, inputVolumeMul: volumeMul }),
              )
              if (result._tag === "Failure") {
                if (result.failure._tag === "ObsSocketError") {
                  yield* disconnect("")
                  return "uncertain" satisfies SetVolumeResult
                }
                return "rejected" satisfies SetVolumeResult
              }
              return "applied" satisfies SetVolumeResult
            }),
          )

        // --- Background loop ------------------------------------------------

        const tick = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          if (conn === undefined) {
            if (now - lastReconnectTry >= RECONNECT_MS) yield* tryConnect(false)
            return
          }
          const pending = autoHide
          if (pending !== undefined && now >= pending.at) {
            autoHide = undefined
            const hidden = yield* Effect.result(setLowerThirdEnabled(pending.scene, pending.itemId, false))
            if (hidden._tag === "Success" && pending.scene === state.currentScene) {
              set({ lowerThirdVisible: false })
              publish()
            }
          }
          if ((state.streaming || state.recording || panelOpen) && now - lastStatusPoll >= POLL_MS) {
            const polled = yield* Effect.result(syncOutputStatus)
            if (polled._tag === "Failure") {
              yield* disconnect("")
              return
            }
            lastStatusPoll = now
            publish()
          }
        })

        const maintain = Effect.forever(
          lock
            .withPermits(1)(tick)
            .pipe(Effect.andThen(Effect.sleep("250 millis"))),
        )

        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => (conn === undefined ? Effect.void : Scope.close(conn.scope, Exit.void))),
        )

        const snapshotOnce = lock.withPermits(1)(
          Effect.gen(function* () {
            const result = yield* Effect.result(connectAndIdentify)
            if (result._tag === "Failure") set({ error: cleanStr(result.failure.message, 120) })
            const snapshot = state
            const old = conn
            conn = undefined
            if (old !== undefined) yield* Scope.close(old.scope, Exit.void)
            return snapshot
          }),
        )

        return Obs.of({
          state: Effect.sync(() => state),
          changes: Stream.fromPubSub(pubsub),
          start: lock.withPermits(1)(tryConnect(true)).pipe(Effect.asVoid),
          maintain,
          command,
          panicEngage,
          panicRestore,
          getDesktopVolume,
          setDesktopVolume,
          volumeChanges: Stream.fromPubSub(volumePubSub),
          snapshotOnce,
        })
      }),
    )
}
