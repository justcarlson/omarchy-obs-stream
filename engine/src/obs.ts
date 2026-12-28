/**
 * OBS WebSocket v5 client backed by an explicit XState 6 lifecycle actor.
 *
 * Connection handshake, request/response correlation, event routing, reconnect
 * backoff, generation-fenced lower-third hide timers, and pending-hide
 * reconciliation are modeled in `obsLifecycleSetup` (matching
 * `spec/ObsBridgeTimer.tla`).
 */
import { createHash } from "node:crypto"
import {
  createEffectActor,
  createEffectLogic,
  type EffectActor,
  send,
  sendAndAwait,
  setupEffect,
  waitFor,
} from "@xstate/effect"
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Queue,
  Result,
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
const DEFAULT_RECONNECT_MS = 5000
const POLL_MS = 1000
const HIDE_RETRY_MS = 1000
const REQUEST_TIMEOUT = "3 seconds"
const CONNECT_WAIT_TIMEOUT = "8 seconds"

export class ObsSocketError extends Schema.TaggedError<ObsSocketError, { readonly brand: unique symbol }>()(
  "ObsSocketError",
  { message: Schema.String },
) {}

/** OBS answered, but said no (or the command was bad). The connection is fine. */
export class ObsRequestError extends Schema.TaggedError<ObsRequestError, { readonly brand: unique symbol }>()(
  "ObsRequestError",
  { message: Schema.String },
) {}

export type ObsError = ObsSocketError | ObsRequestError
export type ActionResult = Omit<ActionMessage, "type">

export interface ObsOptions {
  /** OBS input names. Empty or missing means auto-detect. */
  readonly micInput?: string | undefined
  readonly desktopInput?: string | undefined
  readonly lowerThirdSource: string
  /** Wait before retrying OBS after a failed connect or disconnect. Defaults to 5000 ms. */
  readonly reconnectDelayMs?: number | undefined
  /** Automatically schedule reconnect timers after disconnect. Defaults to true. */
  readonly autoReconnect?: boolean | undefined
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

// --- XState 6 lifecycle schemas & pure guards (mirrors spec/ObsBridgeTimer.tla) ---

export const PendingHide = Schema.Struct({
  gen: Schema.Finite,
  scene: Schema.String,
  itemId: Schema.Finite,
  dueAt: Schema.Finite,
  retryAt: Schema.Finite,
})
export type PendingHide = typeof PendingHide.Type

export const ToggleTarget = Schema.Union([
  Schema.Literal("mic"),
  Schema.Literal("desktop"),
  Schema.Literal("stream"),
  Schema.Literal("record"),
  Schema.Literal("record_pause"),
])
export type ToggleTarget = typeof ToggleTarget.Type

const addUnknownTarget = (
  current: ReadonlyArray<ToggleTarget>,
  target: ToggleTarget,
): ReadonlyArray<ToggleTarget> => (current.includes(target) ? current : [...current, target])

const removeKnownTargets = (
  current: ReadonlyArray<ToggleTarget>,
  targets: ReadonlyArray<ToggleTarget>,
): ReadonlyArray<ToggleTarget> =>
  targets.length === 0 || current.length === 0 ? current : current.filter((item) => !targets.includes(item))

export const ObsMachineContext = Schema.Struct({
  generation: Schema.Finite,
  connectSeq: Schema.Finite,
  reconnectDelayMs: Schema.Finite,
  autoReconnect: Schema.Boolean,
  lowerThirdGen: Schema.Finite,
  pendingHide: Schema.NullOr(PendingHide),
  hideInflightGen: Schema.NullOr(Schema.Finite),
  showInflight: Schema.Boolean,
  toggleUnknown: Schema.Boolean,
  unknownToggles: Schema.Array(ToggleTarget),
  panelOpen: Schema.Boolean,
  lastError: Schema.String,
})
export type ObsMachineContext = typeof ObsMachineContext.Type

export const ObsMachineInput = Schema.Struct({
  reconnectDelayMs: Schema.Finite,
  autoReconnect: Schema.optionalKey(Schema.Boolean),
})
export type ObsMachineInput = typeof ObsMachineInput.Type

const ConnectOutcome = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Connected"), generation: Schema.Finite }),
  Schema.Struct({ _tag: Schema.Literal("Disabled"), error: Schema.String }),
])
export type ConnectOutcome = typeof ConnectOutcome.Type

const SyncOutcome = Schema.Struct({
  pendingHideStillVisible: Schema.Boolean,
  toggleStateKnown: Schema.Boolean,
  knownToggleTargets: Schema.optionalKey(Schema.Array(ToggleTarget)),
})
export type SyncOutcome = typeof SyncOutcome.Type

/** Guard anchor: stale-timer-guard (fences out older lower-third timer generations). */
export const isCurrentHideGen = (pending: PendingHide | null, gen: number): pending is PendingHide =>
  pending !== null && pending.gen === gen

export const toggleTargetFor = (action: string): ToggleTarget | undefined =>
  Option.getOrUndefined(
    Match.value(action).pipe(
      Match.when("toggle_mic", () => "mic" as const),
      Match.when("toggle_desktop_mute", () => "desktop" as const),
      Match.when("toggle_stream", () => "stream" as const),
      Match.when("toggle_record", () => "record" as const),
      Match.when("toggle_record_pause", () => "record_pause" as const),
      Match.option,
    ),
  )

export const isToggleAction = (action: string): boolean => toggleTargetFor(action) !== undefined

export const isHideDue = (
  pending: PendingHide | null,
  hideInflightGen: number | null,
  gen: number,
  now: number,
): pending is PendingHide =>
  isCurrentHideGen(pending, gen) && hideInflightGen !== gen && now >= Math.max(pending.dueAt, pending.retryAt)

export class ObsTransport extends Context.Service<
  ObsTransport,
  {
    readonly connect: (generation: number) => Effect.Effect<ConnectOutcome, ObsError>
    readonly sync: (
      generation: number,
      pendingHide: PendingHide | null,
    ) => Effect.Effect<SyncOutcome, ObsError>
    readonly onDisconnected: (error: string) => Effect.Effect<void>
    readonly onSynced: () => Effect.Effect<void>
    readonly reconcileHide: (generation: number, pending: PendingHide) => Effect.Effect<void>
  }
>()("omarchy-obs-stream/ObsTransport") {}

const Empty = Schema.Struct({})

const connectLogic = createEffectLogic({
  schemas: { input: Schema.Struct({ generation: Schema.Finite }) },
  effect: ({ input }) => ObsTransport.use((transport) => transport.connect(input.generation)),
})

const syncLogic = createEffectLogic({
  schemas: {
    input: Schema.Struct({
      generation: Schema.Finite,
      pendingHide: Schema.NullOr(PendingHide),
    }),
  },
  effect: ({ input }) => ObsTransport.use((transport) => transport.sync(input.generation, input.pendingHide)),
})

const failureText = (failure: unknown): string =>
  Predicate.hasProperty(failure, "message") ? cleanStr(failure.message, 120) : ""

export const obsLifecycleSetup = setupEffect({
  schemas: {
    context: ObsMachineContext,
    input: ObsMachineInput,
    events: {
      CONNECT: Empty,
      DISCONNECTED: Schema.Struct({ generation: Schema.Finite, error: Schema.String }),
      SHOW_ARMED: Schema.Struct({
        gen: Schema.Finite,
        scene: Schema.String,
        itemId: Schema.Finite,
        dueAt: Schema.Finite,
      }),
      SHOW_CONFIRMED: Schema.Struct({ gen: Schema.Finite, dueAt: Schema.Finite }),
      SHOW_ABORTED: Schema.Struct({ gen: Schema.Finite }),
      HIDE_TIMER_FIRED: Schema.Struct({ gen: Schema.Finite, now: Schema.Finite }),
      HIDE_CONFIRMED: Schema.Struct({ gen: Schema.Finite }),
      HIDE_FAILED: Schema.Struct({ gen: Schema.Finite, retryAt: Schema.Finite }),
      TOGGLE_SENT: Schema.Struct({ target: ToggleTarget }),
      TOGGLE_CONFIRMED: Schema.Struct({ targets: Schema.Array(ToggleTarget) }),
      TOGGLE_FAILED_UNKNOWN: Schema.Struct({ target: ToggleTarget }),
      PANEL_OPEN_CHANGED: Schema.Struct({ open: Schema.Boolean }),
      SHUTDOWN: Empty,
    },
    actions: {
      notifyDisconnected: { params: Schema.Struct({ error: Schema.String }) },
      notifySynced: { params: Empty },
      reconcileHide: { params: Schema.Struct({ generation: Schema.Finite, pending: PendingHide }) },
    },
  },
  delays: {
    reconnectDelay: ({ context }) => context.reconnectDelayMs,
  },
  actions: {
    notifyDisconnected: ({ error }) => ObsTransport.use((transport) => transport.onDisconnected(error)),
    notifySynced: () => ObsTransport.use((transport) => transport.onSynced()),
    reconcileHide: ({ generation, pending }) =>
      ObsTransport.use((transport) => transport.reconcileHide(generation, pending)),
  },
  actors: { connectLogic, syncLogic },
}).createMachine({
  context: ({ input }) => ({
    generation: 0,
    connectSeq: 0,
    reconnectDelayMs: input.reconnectDelayMs,
    autoReconnect: input.autoReconnect ?? true,
    lowerThirdGen: 0,
    pendingHide: null,
    hideInflightGen: null,
    showInflight: false,
    toggleUnknown: false,
    unknownToggles: [],
    panelOpen: false,
    lastError: "",
  }),
  initial: "disconnected",
  states: {
    idle: {
      on: {
        CONNECT: { target: "connecting" },
        PANEL_OPEN_CHANGED: ({ context, event }) => ({
          context: { ...context, panelOpen: event.open },
        }),
        HIDE_CONFIRMED: ({ context, event }) =>
          isCurrentHideGen(context.pendingHide, event.gen)
            ? { context: { ...context, pendingHide: null, hideInflightGen: null, showInflight: false } }
            : undefined,
        SHUTDOWN: { target: "stopped" },
      },
    },
    disconnected: {
      always: ({ context }) => (!context.autoReconnect ? { target: "idle" } : undefined),
      after: {
        reconnectDelay: ({ context }) => (context.autoReconnect ? { target: "connecting" } : undefined),
      },
      on: {
        CONNECT: { target: "connecting" },
        PANEL_OPEN_CHANGED: ({ context, event }) => ({
          context: { ...context, panelOpen: event.open },
        }),
        HIDE_CONFIRMED: ({ context, event }) =>
          isCurrentHideGen(context.pendingHide, event.gen)
            ? { context: { ...context, pendingHide: null, hideInflightGen: null, showInflight: false } }
            : undefined,
        SHUTDOWN: { target: "stopped" },
      },
    },
    connecting: {
      invoke: {
        src: "connectLogic",
        input: ({ context }) => ({ generation: context.generation + 1 }),
        onDone: ({ context, event, actions, self }, enq) =>
          Match.value(event.output).pipe(
            Match.tag("Disabled", (disabled) => {
              enq(actions.notifyDisconnected, { self, error: disabled.error })
              return {
                target: "disconnected" as const,
                context: {
                  ...context,
                  connectSeq: context.connectSeq + 1,
                  lastError: disabled.error,
                },
              }
            }),
            Match.tag("Connected", (connected) => ({
              target: "syncing" as const,
              context: {
                ...context,
                generation: connected.generation,
                lastError: "",
              },
            })),
            Match.exhaustive,
          ),
        onError: ({ context, event, actions, self }, enq) => {
          const message = failureText(event.error)
          enq(actions.notifyDisconnected, { self, error: "" })
          return {
            target: "disconnected" as const,
            context: {
              ...context,
              generation: context.generation + 1,
              connectSeq: context.connectSeq + 1,
              hideInflightGen: null,
              lastError: message,
            },
          }
        },
      },
      on: {
        PANEL_OPEN_CHANGED: ({ context, event }) => ({
          context: { ...context, panelOpen: event.open },
        }),
        DISCONNECTED: ({ context, event, actions, self }, enq) => {
          if (event.generation !== context.generation) return undefined
          enq(actions.notifyDisconnected, { self, error: event.error })
          return {
            target: "disconnected",
            context: {
              ...context,
              connectSeq: context.connectSeq + 1,
              hideInflightGen: null,
              lastError: event.error,
            },
          }
        },
        SHUTDOWN: { target: "stopped" },
      },
    },
    syncing: {
      invoke: {
        src: "syncLogic",
        input: ({ context }) => ({
          generation: context.generation,
          pendingHide: context.pendingHide,
        }),
        onDone: ({ context, event, actions, self }, enq) => {
          enq(actions.notifySynced, { self })
          const nextPending =
            context.pendingHide !== null && event.output.pendingHideStillVisible
              ? { ...context.pendingHide, retryAt: 0 }
              : null
          const unknownToggles = event.output.toggleStateKnown
            ? []
            : removeKnownTargets(context.unknownToggles, event.output.knownToggleTargets ?? [])
          return {
            target: "connected" as const,
            context: {
              ...context,
              connectSeq: context.connectSeq + 1,
              pendingHide: nextPending,
              hideInflightGen: null,
              showInflight: false,
              unknownToggles,
              toggleUnknown: unknownToggles.length > 0,
              lastError: "",
            },
          }
        },
        onError: ({ context, event, actions, self }, enq) => {
          const message = failureText(event.error)
          enq(actions.notifyDisconnected, { self, error: "" })
          return {
            target: "disconnected" as const,
            context: {
              ...context,
              connectSeq: context.connectSeq + 1,
              hideInflightGen: null,
              lastError: message,
            },
          }
        },
      },
      on: {
        PANEL_OPEN_CHANGED: ({ context, event }) => ({
          context: { ...context, panelOpen: event.open },
        }),
        DISCONNECTED: ({ context, event, actions, self }, enq) => {
          if (event.generation !== context.generation) return undefined
          enq(actions.notifyDisconnected, { self, error: event.error })
          return {
            target: "disconnected",
            context: {
              ...context,
              connectSeq: context.connectSeq + 1,
              hideInflightGen: null,
              lastError: event.error,
            },
          }
        },
        SHUTDOWN: { target: "stopped" },
      },
    },
    connected: {
      on: {
        DISCONNECTED: ({ context, event, actions, self }, enq) => {
          if (event.generation !== context.generation) return undefined
          enq(actions.notifyDisconnected, { self, error: event.error })
          return {
            target: "disconnected",
            context: {
              ...context,
              hideInflightGen: null,
              lastError: event.error,
            },
          }
        },
        SHOW_ARMED: ({ context, event }) => {
          if (event.gen < context.lowerThirdGen) return undefined
          return {
            context: {
              ...context,
              lowerThirdGen: event.gen,
              showInflight: true,
              hideInflightGen: null,
              pendingHide: {
                gen: event.gen,
                scene: event.scene,
                itemId: event.itemId,
                dueAt: event.dueAt,
                retryAt: 0,
              },
            },
          }
        },
        SHOW_CONFIRMED: ({ context, event }) => {
          if (!isCurrentHideGen(context.pendingHide, event.gen)) return undefined
          return {
            context: {
              ...context,
              showInflight: false,
              pendingHide: { ...context.pendingHide, dueAt: event.dueAt },
            },
          }
        },
        SHOW_ABORTED: ({ context, event }) => {
          if (!isCurrentHideGen(context.pendingHide, event.gen)) return undefined
          return {
            context: {
              ...context,
              showInflight: false,
              hideInflightGen: null,
              pendingHide: null,
            },
          }
        },
        HIDE_TIMER_FIRED: ({ context, event, actions, self }, enq) => {
          if (!isHideDue(context.pendingHide, context.hideInflightGen, event.gen, event.now)) {
            return undefined
          }
          if (context.showInflight) return undefined
          enq(actions.reconcileHide, {
            self,
            generation: context.generation,
            pending: context.pendingHide,
          })
          return {
            context: {
              ...context,
              hideInflightGen: event.gen,
            },
          }
        },
        HIDE_CONFIRMED: ({ context, event }) => {
          if (!isCurrentHideGen(context.pendingHide, event.gen)) return undefined
          return {
            context: {
              ...context,
              showInflight: false,
              hideInflightGen: null,
              pendingHide: null,
            },
          }
        },
        HIDE_FAILED: ({ context, event }) => {
          if (!isCurrentHideGen(context.pendingHide, event.gen)) return undefined
          return {
            context: {
              ...context,
              showInflight: false,
              hideInflightGen: null,
              pendingHide: { ...context.pendingHide, retryAt: event.retryAt },
            },
          }
        },
        TOGGLE_SENT: ({ context, event }) => {
          const unknownToggles = addUnknownTarget(context.unknownToggles, event.target)
          return { context: { ...context, unknownToggles, toggleUnknown: unknownToggles.length > 0 } }
        },
        TOGGLE_CONFIRMED: ({ context, event }) => {
          const unknownToggles = removeKnownTargets(context.unknownToggles, event.targets)
          return { context: { ...context, unknownToggles, toggleUnknown: unknownToggles.length > 0 } }
        },
        TOGGLE_FAILED_UNKNOWN: ({ context, event }) => {
          const unknownToggles = addUnknownTarget(context.unknownToggles, event.target)
          return { context: { ...context, unknownToggles, toggleUnknown: unknownToggles.length > 0 } }
        },
        PANEL_OPEN_CHANGED: ({ context, event }) => ({
          context: { ...context, panelOpen: event.open },
        }),
        SHUTDOWN: { target: "stopped" },
      },
    },
    stopped: { type: "final" },
  },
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

/** Percent-encode like `urllib.parse.quote(value, safe="")`. */
const percentEncode = (value: string): string =>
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
  readonly pending: Map<string, Deferred.Deferred<ObsResponse, ObsError>>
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
const openSocket = (url: string): Effect.Effect<WebSocket, ObsSocketError> =>
  Effect.try({
    try: () => new WebSocket(url),
    catch: (failure) => new ObsSocketError({ message: failureText(failure) }),
  }).pipe(
    Effect.flatMap((ws) =>
      Effect.callback<WebSocket, ObsSocketError>((resume) => {
        ws.onopen = () => resume(Effect.succeed(ws))
        ws.onerror = () => resume(Effect.fail(new ObsSocketError({ message: "Cannot reach OBS WebSocket" })))
        ws.onclose = () => resume(Effect.fail(new ObsSocketError({ message: "Cannot reach OBS WebSocket" })))
        return Effect.sync(() => {
          ws.onopen = null
          ws.onerror = null
          ws.onclose = null
          ws.close()
        })
      }),
    ),
    Effect.timeout("2 seconds"),
    Effect.mapError((failure) =>
      Predicate.isTagged(failure, "ObsSocketError")
        ? failure
        : new ObsSocketError({ message: "Timed out connecting to OBS" }),
    ),
  )

interface Done {
  readonly message: string
  readonly data?: Record<string, unknown>
}

export class Obs extends Context.Service<
  Obs,
  {
    readonly state: Effect.Effect<ObsState>
    readonly toggleUnknown: Effect.Effect<boolean>
    readonly changes: Stream.Stream<ObsState>
    readonly subscribe: Effect.Effect<Stream.Stream<ObsState>, never, Scope.Scope>
    readonly start: Effect.Effect<void>
    readonly maintain: Effect.Effect<never>
    readonly command: (cmd: InboundCommand) => Effect.Effect<Option.Option<ActionResult>>
    readonly panicEngage: (scene: string) => Effect.Effect<PanicResult>
    readonly panicRestore: (prior: {
      readonly scene: string
      readonly micMuted: boolean
    }) => Effect.Effect<PanicResult>
    readonly getDesktopVolume: (inputName?: string) => Effect.Effect<Option.Option<DesktopVolume>>
    readonly setDesktopVolume: (volumeMul: number, inputName?: string) => Effect.Effect<SetVolumeResult>
    readonly volumeChanges: Stream.Stream<DesktopVolume>
    readonly snapshotOnce: Effect.Effect<ObsState>
  }
>()("omarchy-obs-stream/Obs") {
  static readonly layer = (options: ObsOptions) =>
    Layer.effect(
      Obs,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Paths
        const rpcLock = Semaphore.makeUnsafe(1)
        const pubsub = yield* PubSub.unbounded<ObsState>()
        const volumePubSub = yield* PubSub.unbounded<DesktopVolume>()
        const events = yield* Queue.unbounded<InternalEvent>()

        let state = emptyObsState()
        let lastPublished = ""
        let conn: Connection | undefined
        let micInput = ""
        let desktopInput = ""
        let lowerThirdItemId: number | undefined
        let lowerThirdUrlBase = ""
        let lastStatusPoll = 0
        let localSnapshotGen = 0

        const configuredMic = cleanStr(options.micInput ?? "", 120)
        const configuredDesktop = cleanStr(options.desktopInput ?? "", 120)
        const lowerThirdSource = options.lowerThirdSource
        const reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_MS
        const autoReconnect = options.autoReconnect ?? true

        const set = (patch: Partial<ObsState>) => {
          state = { ...state, ...patch }
        }

        const publish = () => {
          const json = JSON.stringify(state)
          if (json === lastPublished) return
          lastPublished = json
          PubSub.publishUnsafe(pubsub, state)
        }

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

        const failPending = (c: Connection, message: string) => {
          for (const deferred of c.pending.values()) {
            Deferred.doneUnsafe(deferred, Exit.fail(new ObsSocketError({ message })))
          }
          c.pending.clear()
        }

        const request = (
          type: string,
          data?: Record<string, unknown>,
        ): Effect.Effect<Record<string, unknown>, ObsError> =>
          Effect.suspend(() => {
            const c = conn
            if (c === undefined) return Effect.fail(new ObsSocketError({ message: "OBS not connected" }))
            const id = crypto.randomUUID()
            const deferred = Deferred.makeUnsafe<ObsResponse, ObsError>()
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

        const closeConnection = (error: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            const old = conn
            conn = undefined
            lowerThirdItemId = undefined
            if (old !== undefined) {
              failPending(old, "OBS disconnected")
              yield* Scope.close(old.scope, Exit.void)
            }
            const wasConnected = state.connected
            const oldError = state.error
            state = emptyObsState(cleanStr(error, 120))
            if (wasConnected || oldError !== state.error) publish()
          })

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

        type SceneItemLookup =
          | { readonly _tag: "Enabled" }
          | { readonly _tag: "Disabled" }
          | { readonly _tag: "Missing" }

        const lookupSceneItem = (
          sceneName: string,
          itemId: number,
        ): Effect.Effect<SceneItemLookup, ObsError> =>
          request("GetSceneItemList", { sceneName }).pipe(
            Effect.map((data): SceneItemLookup => {
              const items = Option.getOrUndefined(decodeSceneItems(data))?.sceneItems ?? []
              const item = items.find(
                (entry) => entry.sceneItemId === itemId && entry.sourceName === lowerThirdSource,
              )
              if (item === undefined) return { _tag: "Missing" }
              return item.sceneItemEnabled === true ? { _tag: "Enabled" } : { _tag: "Disabled" }
            }),
          )

        const isSceneItemEnabled = (sceneName: string, itemId: number): Effect.Effect<boolean> =>
          lookupSceneItem(sceneName, itemId).pipe(
            Effect.map((item) =>
              Match.value(item).pipe(
                Match.tag("Enabled", () => true),
                Match.tag("Disabled", () => false),
                Match.tag("Missing", () => false),
                Match.exhaustive,
              ),
            ),
            Effect.orElseSucceed(() => true),
          )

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
          const streamRaw = Option.getOrUndefined(decodeOutputStatus(yield* request("GetStreamStatus")))
          const stream = streamRaw ?? noOutput
          set({
            streaming: stream.outputActive === true,
            streamReconnecting: stream.outputReconnecting === true,
            streamTimecode: compactTimecode(stream.outputTimecode),
            streamSkippedFrames: Math.trunc(stream.outputSkippedFrames ?? 0),
            streamCongestion: Math.round((stream.outputCongestion ?? 0) * 1000) / 1000,
          })
          const recordRaw = Option.getOrUndefined(decodeOutputStatus(yield* request("GetRecordStatus")))
          const record = recordRaw ?? noOutput
          const wasRecording = state.recording
          set({
            recording: record.outputActive === true,
            recordPaused: record.outputPaused === true,
            recordTimecode: compactTimecode(record.outputTimecode),
          })
          if (wasRecording && !state.recording) set({ chapterCount: 0, lastChapter: "" })
          return {
            streamSynced: streamRaw?.outputActive !== undefined,
            recordSynced: recordRaw?.outputActive !== undefined,
            recordPauseSynced: recordRaw?.outputPaused !== undefined,
          }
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

        /** Guard anchor: sync-toggle-guard (re-reads authoritative toggle state from OBS on sync). */
        const syncFullState = Effect.gen(function* () {
          parseScenes(yield* request("GetSceneList"))
          const outputs = yield* syncOutputStatus
          yield* resolveAudioInputs

          const mic = yield* request("GetInputMute", { inputName: micInput }).pipe(Effect.option)
          const micMuted = Option.isSome(mic)
            ? Option.getOrUndefined(decodeMute(mic.value))?.inputMuted
            : undefined
          const micSynced = micMuted !== undefined
          if (micSynced) {
            set({ micAvailable: true, micMuted })
          } else if (Option.isNone(mic)) {
            set({ micAvailable: false })
          }
          const desktop = yield* request("GetInputMute", { inputName: desktopInput }).pipe(Effect.option)
          const desktopMuted = Option.isSome(desktop)
            ? Option.getOrUndefined(decodeMute(desktop.value))?.inputMuted
            : undefined
          const desktopSynced = desktopMuted !== undefined
          if (desktopSynced) {
            set({ desktopAvailable: true, desktopMuted })
          } else if (Option.isNone(desktop)) {
            set({ desktopAvailable: false })
          }

          yield* syncLowerThirdForScene(state.currentScene)
          yield* syncLowerThirdSettings
          lastStatusPoll = yield* Clock.currentTimeMillis
          const knownToggleTargets: Array<ToggleTarget> = []
          if (outputs.streamSynced) knownToggleTargets.push("stream")
          if (outputs.recordSynced) knownToggleTargets.push("record")
          if (outputs.recordPauseSynced) knownToggleTargets.push("record_pause")
          if (micSynced) knownToggleTargets.push("mic")
          if (desktopSynced) knownToggleTargets.push("desktop")
          return {
            toggleStateKnown:
              outputs.streamSynced &&
              outputs.recordSynced &&
              outputs.recordPauseSynced &&
              micSynced &&
              desktopSynced,
            knownToggleTargets,
          }
        })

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

        const openAndIdentify = (targetGeneration: number): Effect.Effect<ConnectOutcome, ObsError> =>
          Effect.gen(function* () {
            const cfg = yield* loadWsConfig
            if (!cfg.enabled) {
              return { _tag: "Disabled", error: "OBS WebSocket server disabled in OBS settings" } as const
            }
            const ws = yield* openSocket(`ws://${cfg.host}:${cfg.port}`)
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
                  if (envelope.value.op === 5) offerEvent(targetGeneration, envelope.value.d)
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

            const connection: Connection = { generation: targetGeneration, ws, scope, pending: new Map() }
            yield* closeConnection("")
            conn = connection
            yield* readLoop(connection, inbox).pipe(Effect.forkIn(scope))
            return { _tag: "Connected", generation: targetGeneration } as const
          })

        const setLowerThirdEnabled = (scene: string, itemId: number, enabled: boolean) =>
          request("SetSceneItemEnabled", { sceneName: scene, sceneItemId: itemId, sceneItemEnabled: enabled })

        let actorRef: EffectActor<typeof obsLifecycleSetup>

        const notifyActorDisconnect = (targetGeneration: number, error: string) =>
          send(actorRef, { type: "DISCONNECTED", generation: targetGeneration, error }).pipe(Effect.ignore)

        const notifyActorDisconnectAndWait = (targetGeneration: number, error: string) =>
          sendAndAwait(actorRef, { type: "DISCONNECTED", generation: targetGeneration, error }).pipe(
            Effect.asVoid,
            Effect.ignore,
          )

        const transport = ObsTransport.of({
          connect: (targetGeneration) => openAndIdentify(targetGeneration),
          sync: (targetGeneration, pendingHide) =>
            rpcLock.withPermits(1)(
              Effect.gen(function* () {
                if (conn === undefined || conn.generation !== targetGeneration) {
                  return yield* new ObsSocketError({ message: "OBS not connected" })
                }
                set({ connected: true, error: "" })
                const { toggleStateKnown, knownToggleTargets } = yield* syncFullState
                let pendingHideStillVisible = false
                if (pendingHide !== null) {
                  pendingHideStillVisible =
                    pendingHide.scene === state.currentScene && lowerThirdItemId === pendingHide.itemId
                      ? state.lowerThirdVisible
                      : yield* isSceneItemEnabled(pendingHide.scene, pendingHide.itemId)
                }
                return { pendingHideStillVisible, toggleStateKnown, knownToggleTargets }
              }),
            ),
          onDisconnected: (error) => closeConnection(error),
          onSynced: () => Effect.sync(() => publish()),
          reconcileHide: (targetGeneration, pending) =>
            rpcLock
              .withPermits(1)(
                Effect.gen(function* () {
                  if (conn === undefined || conn.generation !== targetGeneration) {
                    return
                  }
                  const snapshot = actorRef.getSnapshot()
                  if (
                    !snapshot.matches("connected") ||
                    snapshot.context.showInflight ||
                    !isCurrentHideGen(snapshot.context.pendingHide, pending.gen) ||
                    snapshot.context.pendingHide.scene !== pending.scene ||
                    snapshot.context.pendingHide.itemId !== pending.itemId
                  ) {
                    return
                  }
                  const item = yield* Effect.result(lookupSceneItem(pending.scene, pending.itemId))
                  if (Result.isFailure(item)) {
                    if (Predicate.isTagged(item.failure, "ObsSocketError")) {
                      yield* notifyActorDisconnect(targetGeneration, "")
                      return
                    }
                    const now = yield* Clock.currentTimeMillis
                    yield* send(actorRef, {
                      type: "HIDE_FAILED",
                      gen: pending.gen,
                      retryAt: now + HIDE_RETRY_MS,
                    })
                    return
                  }
                  const stillEnabled = Match.value(item.success).pipe(
                    Match.tag("Enabled", () => true),
                    Match.tag("Disabled", () => false),
                    Match.tag("Missing", () => false),
                    Match.exhaustive,
                  )
                  if (!stillEnabled) {
                    yield* send(actorRef, { type: "HIDE_CONFIRMED", gen: pending.gen })
                    if (pending.scene === state.currentScene && lowerThirdItemId === pending.itemId) {
                      set({ lowerThirdVisible: false })
                      publish()
                    }
                    return
                  }
                  const hidden = yield* Effect.result(
                    setLowerThirdEnabled(pending.scene, pending.itemId, false),
                  )
                  // Guard anchor: clear-before-hide-guard (clear obligation only after OBS confirms hide).
                  if (Result.isSuccess(hidden)) {
                    yield* send(actorRef, { type: "HIDE_CONFIRMED", gen: pending.gen })
                    if (pending.scene === state.currentScene && lowerThirdItemId === pending.itemId) {
                      set({ lowerThirdVisible: false })
                      publish()
                    }
                    return
                  }
                  if (Predicate.isTagged(hidden.failure, "ObsSocketError")) {
                    yield* notifyActorDisconnect(targetGeneration, "")
                    return
                  }
                  const now = yield* Clock.currentTimeMillis
                  yield* send(actorRef, {
                    type: "HIDE_FAILED",
                    gen: pending.gen,
                    retryAt: now + HIDE_RETRY_MS,
                  })
                }),
              )
              .pipe(Effect.ignore),
        })

        actorRef = yield* createEffectActor(obsLifecycleSetup, {
          input: { reconnectDelayMs, autoReconnect },
        }).pipe(Effect.provideService(ObsTransport, transport))

        const ensureConnected = Effect.gen(function* () {
          const snapshot = actorRef.getSnapshot()
          if (snapshot.matches("connected") && conn !== undefined) return true
          const beforeSeq = snapshot.context.connectSeq
          yield* send(actorRef, { type: "CONNECT" })
          const waited = yield* waitFor(
            actorRef,
            (next) => next.matches("connected") || next.context.connectSeq > beforeSeq,
            { timeout: CONNECT_WAIT_TIMEOUT },
          ).pipe(Effect.option)
          return Option.isSome(waited) && waited.value.matches("connected") && conn !== undefined
        })

        const handleEvent = (type: string, ed: EventData): Effect.Effect<void> =>
          Option.getOrElse(
            Match.value(type).pipe(
              Match.when("ExitStarted", () =>
                Effect.gen(function* () {
                  const activeGen = conn?.generation
                  if (activeGen !== undefined) yield* notifyActorDisconnect(activeGen, "")
                }),
              ),
              Match.when("InputMuteStateChanged", () =>
                Effect.sync(() => {
                  const muted = ed.inputMuted === true
                  if (ed.inputName === micInput) set({ micAvailable: true, micMuted: muted })
                  else if (ed.inputName === desktopInput) set({ desktopAvailable: true, desktopMuted: muted })
                  else return
                  publish()
                }),
              ),
              Match.when("InputVolumeChanged", () =>
                Effect.sync(() => {
                  if (ed.inputName !== undefined && ed.inputVolumeMul !== undefined) {
                    PubSub.publishUnsafe(volumePubSub, {
                      inputName: ed.inputName,
                      volumeMul: ed.inputVolumeMul,
                    })
                  }
                }),
              ),
              Match.when("CurrentProgramSceneChanged", () =>
                Effect.gen(function* () {
                  const scene = cleanStr(ed.sceneName ?? "")
                  set({ currentScene: scene })
                  yield* syncLowerThirdForScene(scene)
                  publish()
                }),
              ),
              Match.when("SceneListChanged", () =>
                Effect.gen(function* () {
                  const refreshed = yield* request("GetSceneList").pipe(Effect.option)
                  if (Option.isNone(refreshed)) return
                  parseScenes(refreshed.value)
                  publish()
                }),
              ),
              Match.when("StreamStateChanged", () =>
                Effect.sync(() => {
                  const active = ed.outputActive === true
                  set({ streaming: active, streamReconnecting: (ed.outputState ?? "").includes("RECONNECT") })
                  if (!active) set({ streamTimecode: "00:00", streamSkippedFrames: 0, streamCongestion: 0 })
                  publish()
                }),
              ),
              Match.when("RecordStateChanged", () =>
                Effect.sync(() => {
                  const wasRecording = state.recording
                  set({
                    recording: ed.outputActive === true,
                    recordPaused: (ed.outputState ?? "").includes("PAUSED"),
                  })
                  if (wasRecording && !state.recording) {
                    set({ recordTimecode: "00:00", chapterCount: 0, lastChapter: "" })
                  }
                  publish()
                }),
              ),
              Match.when("SceneItemEnableStateChanged", () =>
                Effect.sync(() => {
                  if (
                    ed.sceneName === state.currentScene &&
                    lowerThirdItemId !== undefined &&
                    ed.sceneItemId === lowerThirdItemId
                  ) {
                    set({ lowerThirdVisible: ed.sceneItemEnabled === true })
                    publish()
                  }
                }),
              ),
              Match.option,
            ),
            () => Effect.void,
          )

        const processEvent = (event: InternalEvent): Effect.Effect<void> =>
          rpcLock.withPermits(1)(
            Effect.gen(function* () {
              const current = conn
              if (current === undefined || event.generation !== current.generation) return
              if (event.kind === "closed") {
                yield* notifyActorDisconnect(current.generation, "")
                return
              }
              yield* handleEvent(event.type, event.data)
            }),
          )

        yield* Effect.forever(Queue.take(events).pipe(Effect.flatMap(processEvent))).pipe(Effect.forkScoped)

        const runCommand = (
          action: string,
          cmd: InboundCommand,
        ): Effect.Effect<Option.Option<Done>, ObsError> =>
          Option.getOrElse(
            Match.value(action).pipe(
              Match.when("toggle_mic", () =>
                Effect.gen(function* () {
                  const res = Option.getOrUndefined(
                    decodeToggle(yield* request("ToggleInputMute", { inputName: micInput })),
                  )
                  const muted = res?.inputMuted === true
                  set({ micAvailable: true, micMuted: muted })
                  publish()
                  return Option.some<Done>({ message: muted ? "muted" : "live", data: { micMuted: muted } })
                }),
              ),
              Match.when("set_mic_mute", () =>
                Effect.gen(function* () {
                  const muted = cmd.muted ?? true
                  yield* request("SetInputMute", { inputName: micInput, inputMuted: muted })
                  set({ micAvailable: true, micMuted: muted })
                  publish()
                  return Option.some<Done>({ message: muted ? "muted" : "live", data: { micMuted: muted } })
                }),
              ),
              Match.when("toggle_desktop_mute", () =>
                Effect.gen(function* () {
                  const res = Option.getOrUndefined(
                    decodeToggle(yield* request("ToggleInputMute", { inputName: desktopInput })),
                  )
                  const muted = res?.inputMuted === true
                  set({ desktopAvailable: true, desktopMuted: muted })
                  publish()
                  return Option.some<Done>({
                    message: muted ? "muted" : "live",
                    data: { desktopMuted: muted },
                  })
                }),
              ),
              Match.when("switch_scene", () =>
                Effect.gen(function* () {
                  const target = cleanStr(cmd.sceneName ?? "")
                  if (target === "") return yield* new ObsRequestError({ message: "No scene specified" })
                  yield* request("SetCurrentProgramScene", { sceneName: target })
                  set({ currentScene: target })
                  yield* syncLowerThirdForScene(target)
                  publish()
                  return Option.some<Done>({ message: target, data: { sceneName: target } })
                }),
              ),
              Match.when("cycle_scene", () =>
                Effect.gen(function* () {
                  const scenes = state.scenes
                  if (scenes.length === 0)
                    return yield* new ObsRequestError({ message: "No scenes available" })
                  const direction = (cmd.direction ?? 1) >= 0 ? 1 : -1
                  const index = scenes.indexOf(state.currentScene)
                  const next =
                    scenes[(((index + direction) % scenes.length) + scenes.length) % scenes.length] ?? ""
                  yield* request("SetCurrentProgramScene", { sceneName: next })
                  set({ currentScene: next })
                  yield* syncLowerThirdForScene(next)
                  publish()
                  return Option.some<Done>({ message: next, data: { sceneName: next } })
                }),
              ),
              Match.when("toggle_stream", () =>
                Effect.gen(function* () {
                  const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleStream")))
                  const active = res?.outputActive === true
                  set({ streaming: active })
                  publish()
                  return Option.some<Done>({
                    message: active ? "started" : "stopped",
                    data: { streaming: active },
                  })
                }),
              ),
              Match.when("toggle_record", () =>
                Effect.gen(function* () {
                  const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleRecord")))
                  const active = res?.outputActive === true
                  set({ recording: active })
                  if (!active) set({ recordPaused: false, chapterCount: 0, lastChapter: "" })
                  publish()
                  return Option.some<Done>({
                    message: active ? "started" : "stopped",
                    data: { recording: active },
                  })
                }),
              ),
              Match.when("toggle_record_pause", () =>
                Effect.gen(function* () {
                  const res = Option.getOrUndefined(decodeToggle(yield* request("ToggleRecordPause")))
                  const paused = res?.outputPaused === true
                  set({ recordPaused: paused })
                  publish()
                  return Option.some<Done>({
                    message: paused ? "paused" : "resumed",
                    data: { recordPaused: paused },
                  })
                }),
              ),
              Match.when("create_chapter", () =>
                Effect.gen(function* () {
                  if (!state.recording) {
                    return yield* new ObsRequestError({ message: "Not currently recording" })
                  }
                  const name = cleanStr(cmd.chapterName ?? "", 100)
                  yield* request("CreateRecordChapter", name !== "" ? { chapterName: name } : {})
                  const count = state.chapterCount + 1
                  const label = name !== "" ? name : `Chapter ${count} (${state.recordTimecode})`
                  set({ chapterCount: count, lastChapter: label })
                  publish()
                  return Option.some<Done>({ message: label, data: { chapterName: name, label } })
                }),
              ),
              Match.when("trigger_lower_third", () =>
                Effect.gen(function* () {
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
                    const query = `name=${percentEncode(name)}&role=${percentEncode(role)}&hold=${percentEncode(String(hold))}`
                    yield* request("SetInputSettings", {
                      inputName: lowerThirdSource,
                      inputSettings: { url: `${lowerThirdUrlBase}?${query}` },
                      overlay: true,
                    })
                    set({ lowerThirdName: name, lowerThirdRole: role, lowerThirdHold: hold })
                  }

                  // Arm pending hide obligation with a fresh generation BEFORE sending SetSceneItemEnabled(true).
                  const nowBefore = yield* Clock.currentTimeMillis
                  const holdMs = (state.lowerThirdHold + 1.2) * 1000
                  const nextGen = actorRef.getSnapshot().context.lowerThirdGen + 1
                  yield* sendAndAwait(actorRef, {
                    type: "SHOW_ARMED",
                    gen: nextGen,
                    scene,
                    itemId,
                    dueAt: nowBefore + holdMs,
                  }).pipe(Effect.ignore)

                  if (state.lowerThirdVisible) {
                    const preHidden = yield* Effect.result(setLowerThirdEnabled(scene, itemId, false))
                    if (Result.isFailure(preHidden)) {
                      if (Predicate.isTagged(preHidden.failure, "ObsRequestError")) {
                        const now = yield* Clock.currentTimeMillis
                        yield* sendAndAwait(actorRef, {
                          type: "HIDE_FAILED",
                          gen: nextGen,
                          retryAt: now + HIDE_RETRY_MS,
                        }).pipe(Effect.ignore)
                      }
                      return yield* preHidden.failure
                    }
                    yield* Effect.sleep("120 millis")
                  }

                  const shown = yield* Effect.result(setLowerThirdEnabled(scene, itemId, true))
                  if (Result.isFailure(shown)) {
                    if (Predicate.isTagged(shown.failure, "ObsRequestError")) {
                      const stillVisible = yield* isSceneItemEnabled(scene, itemId)
                      if (!stillVisible) {
                        yield* sendAndAwait(actorRef, { type: "SHOW_ABORTED", gen: nextGen }).pipe(
                          Effect.ignore,
                        )
                      } else {
                        const now = yield* Clock.currentTimeMillis
                        yield* sendAndAwait(actorRef, {
                          type: "HIDE_FAILED",
                          gen: nextGen,
                          retryAt: now + HIDE_RETRY_MS,
                        }).pipe(Effect.ignore)
                      }
                    }
                    return yield* shown.failure
                  }

                  const nowAfter = yield* Clock.currentTimeMillis
                  yield* send(actorRef, {
                    type: "SHOW_CONFIRMED",
                    gen: nextGen,
                    dueAt: nowAfter + holdMs,
                  })
                  set({ lowerThirdVisible: true })
                  publish()
                  return Option.some<Done>({ message: "shown", data: { visible: true } })
                }),
              ),
              Match.when("hide_lower_third", () =>
                Effect.gen(function* () {
                  const scene = state.currentScene
                  if (lowerThirdItemId === undefined) yield* syncLowerThirdForScene(scene)
                  const pending = actorRef.getSnapshot().context.pendingHide
                  const targetScene = lowerThirdItemId !== undefined ? scene : pending?.scene
                  const targetItemId = lowerThirdItemId ?? pending?.itemId
                  const matchesPending =
                    pending !== null &&
                    targetScene !== undefined &&
                    targetItemId !== undefined &&
                    pending.scene === targetScene &&
                    pending.itemId === targetItemId
                  const recordHideFailure = (err: ObsError) =>
                    Effect.gen(function* () {
                      if (Predicate.isTagged(err, "ObsRequestError") && matchesPending) {
                        const now = yield* Clock.currentTimeMillis
                        yield* send(actorRef, {
                          type: "HIDE_FAILED",
                          gen: pending.gen,
                          retryAt: now + HIDE_RETRY_MS,
                        })
                      }
                    })
                  if (targetScene !== undefined && targetItemId !== undefined) {
                    const item = yield* Effect.result(lookupSceneItem(targetScene, targetItemId))
                    if (Result.isFailure(item)) {
                      yield* recordHideFailure(item.failure)
                      return yield* item.failure
                    }
                    const isEnabled = Match.value(item.success).pipe(
                      Match.tag("Enabled", () => true),
                      Match.tag("Disabled", () => false),
                      Match.tag("Missing", () => false),
                      Match.exhaustive,
                    )
                    if (isEnabled) {
                      const hidden = yield* Effect.result(
                        setLowerThirdEnabled(targetScene, targetItemId, false),
                      )
                      if (Result.isFailure(hidden)) {
                        yield* recordHideFailure(hidden.failure)
                        return yield* hidden.failure
                      }
                    }
                  }
                  if (matchesPending) {
                    yield* sendAndAwait(actorRef, { type: "HIDE_CONFIRMED", gen: pending.gen }).pipe(
                      Effect.ignore,
                    )
                  }
                  if (targetScene === undefined || targetScene === scene) set({ lowerThirdVisible: false })
                  publish()
                  return Option.some<Done>({ message: "hidden", data: { visible: false } })
                }),
              ),
              Match.option,
            ),
            () => Effect.succeed(Option.none<Done>()),
          )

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
          Effect.gen(function* () {
            const action = cmd.cmd.trim()
            const notify = cmd.notify ?? false

            if (action === "set_panel_open") {
              const open = cmd.open ?? false
              yield* sendAndAwait(actorRef, { type: "PANEL_OPEN_CHANGED", open }).pipe(Effect.ignore)
              if (open) {
                const ok = yield* ensureConnected
                if (ok) {
                  yield* rpcLock.withPermits(1)(
                    Effect.gen(function* () {
                      const synced = yield* Effect.result(syncFullState)
                      if (Result.isFailure(synced)) {
                        const activeGen = conn?.generation
                        if (activeGen !== undefined) yield* notifyActorDisconnect(activeGen, "")
                      } else {
                        if (synced.success.knownToggleTargets.length > 0) {
                          yield* sendAndAwait(actorRef, {
                            type: "TOGGLE_CONFIRMED",
                            targets: synced.success.knownToggleTargets,
                          }).pipe(Effect.ignore)
                        }
                        publish()
                      }
                    }),
                  )
                }
              }
              return Option.none<ActionResult>()
            }

            if (action === "refresh") {
              if (!actorRef.getSnapshot().matches("connected") || conn === undefined) {
                const ok = yield* ensureConnected
                return Option.some(
                  ok
                    ? toActionResult(action, notify, { message: "" })
                    : failure(action, notify, "OBS not running"),
                )
              }
              return yield* rpcLock.withPermits(1)(
                Effect.gen(function* () {
                  const synced = yield* Effect.result(syncFullState)
                  if (Result.isFailure(synced)) {
                    const activeGen = conn?.generation
                    if (activeGen !== undefined) {
                      yield* notifyActorDisconnect(activeGen, synced.failure.message)
                    }
                    return Option.some(failure(action, notify, synced.failure.message))
                  }
                  if (synced.success.knownToggleTargets.length > 0) {
                    yield* sendAndAwait(actorRef, {
                      type: "TOGGLE_CONFIRMED",
                      targets: synced.success.knownToggleTargets,
                    }).pipe(Effect.ignore)
                  }
                  publish()
                  return Option.some(toActionResult(action, false, { message: "Refreshed" }))
                }),
              )
            }

            if (!(yield* ensureConnected)) {
              return Option.some(failure(action, notify, "OBS not running"))
            }

            return yield* rpcLock.withPermits(1)(
              Effect.gen(function* () {
                const toggleTarget = toggleTargetFor(action)
                const wasTargetUnknown =
                  toggleTarget !== undefined &&
                  actorRef.getSnapshot().context.unknownToggles.includes(toggleTarget)
                if (toggleTarget !== undefined) {
                  yield* sendAndAwait(actorRef, { type: "TOGGLE_SENT", target: toggleTarget }).pipe(
                    Effect.ignore,
                  )
                }
                const result = yield* Effect.result(runCommand(action, cmd))
                if (Result.isSuccess(result)) {
                  if (toggleTarget !== undefined && !wasTargetUnknown) {
                    yield* sendAndAwait(actorRef, {
                      type: "TOGGLE_CONFIRMED",
                      targets: [toggleTarget],
                    }).pipe(Effect.ignore)
                  }
                  return Option.some(
                    Option.match(result.success, {
                      onNone: () => failure(action, false, `Unknown command: ${action}`),
                      onSome: (done) => toActionResult(action, notify, done),
                    }),
                  )
                }
                if (Predicate.isTagged(result.failure, "ObsSocketError")) {
                  if (toggleTarget !== undefined) {
                    yield* sendAndAwait(actorRef, {
                      type: "TOGGLE_FAILED_UNKNOWN",
                      target: toggleTarget,
                    }).pipe(Effect.ignore)
                  }
                  const activeGen = conn?.generation
                  if (activeGen !== undefined) yield* notifyActorDisconnectAndWait(activeGen, "")
                } else if (toggleTarget !== undefined && !wasTargetUnknown) {
                  yield* sendAndAwait(actorRef, {
                    type: "TOGGLE_CONFIRMED",
                    targets: [toggleTarget],
                  }).pipe(Effect.ignore)
                }
                return Option.some(failure(action, notify, cleanStr(result.failure.message, 120)))
              }),
            )
          })

        const withConnection = (run: Effect.Effect<PanicResult, ObsError>) =>
          Effect.gen(function* () {
            if (!(yield* ensureConnected)) {
              return { ok: false, message: "OBS not running" } satisfies PanicResult
            }
            return yield* rpcLock.withPermits(1)(
              Effect.gen(function* () {
                const result = yield* Effect.result(run)
                if (Result.isSuccess(result)) return result.success
                if (Predicate.isTagged(result.failure, "ObsSocketError")) {
                  const activeGen = conn?.generation
                  if (activeGen !== undefined) yield* notifyActorDisconnect(activeGen, "")
                }
                return { ok: false, message: cleanStr(result.failure.message, 120) } satisfies PanicResult
              }),
            )
          })

        const panicEngage = (scene: string) =>
          withConnection(
            Effect.gen(function* () {
              const problems: Array<string> = []
              if (micInput !== "") {
                const muted = yield* Effect.result(
                  request("SetInputMute", { inputName: micInput, inputMuted: true }),
                )
                if (Result.isFailure(muted)) problems.push(muted.failure.message)
                else set({ micAvailable: true, micMuted: true })
              }
              const switched = yield* Effect.result(request("SetCurrentProgramScene", { sceneName: scene }))
              if (Result.isFailure(switched)) problems.push(switched.failure.message)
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
              if (Result.isFailure(switched)) problems.push(switched.failure.message)
              else if (prior.scene !== "") {
                set({ currentScene: prior.scene })
                yield* syncLowerThirdForScene(prior.scene)
              }
              if (micInput !== "") {
                const unmuted = yield* Effect.result(
                  request("SetInputMute", { inputName: micInput, inputMuted: prior.micMuted }),
                )
                if (Result.isFailure(unmuted)) problems.push(unmuted.failure.message)
                else set({ micAvailable: true, micMuted: prior.micMuted })
              }
              publish()
              return problems.length === 0
                ? ({ ok: true, message: prior.scene } satisfies PanicResult)
                : ({ ok: false, message: problems.join("; ") } satisfies PanicResult)
            }),
          )

        const getDesktopVolume = (inputName?: string): Effect.Effect<Option.Option<DesktopVolume>> =>
          rpcLock.withPermits(1)(
            Effect.gen(function* () {
              if (conn === undefined) return Option.none<DesktopVolume>()
              const target = inputName ?? desktopInput
              if (target === "") return Option.none<DesktopVolume>()
              const result = yield* Effect.result(request("GetInputVolume", { inputName: target }))
              if (Result.isFailure(result)) {
                if (Predicate.isTagged(result.failure, "ObsSocketError")) {
                  yield* notifyActorDisconnect(conn.generation, "")
                }
                return Option.none<DesktopVolume>()
              }
              const mul = Option.getOrUndefined(decodeVolume(result.success))?.inputVolumeMul
              return mul === undefined
                ? Option.none<DesktopVolume>()
                : Option.some({ inputName: target, volumeMul: mul })
            }),
          )

        const setDesktopVolume = (volumeMul: number, inputName?: string): Effect.Effect<SetVolumeResult> =>
          rpcLock.withPermits(1)(
            Effect.gen(function* () {
              if (conn === undefined) return "rejected" satisfies SetVolumeResult
              const target = inputName ?? desktopInput
              if (target === "") return "rejected" satisfies SetVolumeResult
              const result = yield* Effect.result(
                request("SetInputVolume", { inputName: target, inputVolumeMul: volumeMul }),
              )
              if (Result.isFailure(result)) {
                if (Predicate.isTagged(result.failure, "ObsSocketError")) {
                  yield* notifyActorDisconnect(conn.generation, "")
                  return "uncertain" satisfies SetVolumeResult
                }
                return "rejected" satisfies SetVolumeResult
              }
              return "applied" satisfies SetVolumeResult
            }),
          )

        const tick = Effect.gen(function* () {
          const snapshot = actorRef.getSnapshot()
          if (!snapshot.matches("connected") || conn === undefined) return
          const now = yield* Clock.currentTimeMillis
          const pending = snapshot.context.pendingHide
          if (pending !== null && isHideDue(pending, snapshot.context.hideInflightGen, pending.gen, now)) {
            yield* send(actorRef, { type: "HIDE_TIMER_FIRED", gen: pending.gen, now })
          }
          if (
            (state.streaming || state.recording || snapshot.context.panelOpen) &&
            now - lastStatusPoll >= POLL_MS
          ) {
            yield* rpcLock.withPermits(1)(
              Effect.gen(function* () {
                if (conn === undefined) return
                const polled = yield* Effect.result(syncOutputStatus)
                if (Result.isFailure(polled)) {
                  yield* notifyActorDisconnect(conn.generation, "")
                  return
                }
                const pollTargets: Array<ToggleTarget> = []
                if (polled.success.streamSynced) pollTargets.push("stream")
                if (polled.success.recordSynced) pollTargets.push("record")
                if (polled.success.recordPauseSynced) pollTargets.push("record_pause")
                if (pollTargets.length > 0) {
                  yield* send(actorRef, { type: "TOGGLE_CONFIRMED", targets: pollTargets })
                }
                lastStatusPoll = now
                publish()
              }),
            )
          }
        })

        const maintain = Effect.forever(tick.pipe(Effect.andThen(Effect.sleep("250 millis"))))

        yield* Effect.addFinalizer(() =>
          send(actorRef, { type: "SHUTDOWN" }).pipe(
            Effect.andThen(
              Effect.suspend(() => (conn === undefined ? Effect.void : Scope.close(conn.scope, Exit.void))),
            ),
          ),
        )

        const snapshotOnce = rpcLock.withPermits(1)(
          Effect.gen(function* () {
            const targetGen = --localSnapshotGen
            const result = yield* Effect.result(
              openAndIdentify(targetGen).pipe(
                Effect.flatMap((outcome) =>
                  Match.value(outcome).pipe(
                    Match.tag("Disabled", (disabled) =>
                      Effect.sync(() => {
                        set({ error: disabled.error })
                      }),
                    ),
                    Match.tag("Connected", () =>
                      Effect.gen(function* () {
                        set({ connected: true, error: "" })
                        yield* syncFullState
                      }),
                    ),
                    Match.exhaustive,
                  ),
                ),
              ),
            )
            if (Result.isFailure(result)) set({ error: cleanStr(result.failure.message, 120) })
            const snapshot = state
            const old = conn
            conn = undefined
            if (old !== undefined) yield* Scope.close(old.scope, Exit.void)
            return snapshot
          }),
        )

        return Obs.of({
          state: Effect.sync(() => state),
          toggleUnknown: Effect.sync(() => actorRef.getSnapshot().context.toggleUnknown),
          changes: Stream.fromPubSub(pubsub),
          subscribe: Effect.map(PubSub.subscribe(pubsub), (sub) => Stream.fromSubscription(sub)),
          start: ensureConnected.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (lastPublished === "") publish()
              }),
            ),
            Effect.asVoid,
          ),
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
