/**
 * Wire and file formats. Everything that crosses a process or disk boundary is
 * described here with Effect `Schema`.
 */
import { Schema } from "effect"

// --- Stream Mode -----------------------------------------------------------

export const StreamModeMode = Schema.Literals(["off", "auto", "manual"])
export type StreamModeMode = typeof StreamModeMode.Type

// --- Outbound state (frozen contract with the QML panel) --------------------

/** Fields owned by the OBS client. These match the original Python bridge. */
export const ObsStateFields = {
  connected: Schema.Boolean,
  streaming: Schema.Boolean,
  streamReconnecting: Schema.Boolean,
  streamTimecode: Schema.String,
  streamSkippedFrames: Schema.Finite,
  streamCongestion: Schema.Finite,
  recording: Schema.Boolean,
  recordPaused: Schema.Boolean,
  recordTimecode: Schema.String,
  currentScene: Schema.String,
  scenes: Schema.Array(Schema.String),
  micMuted: Schema.Boolean,
  micAvailable: Schema.Boolean,
  desktopMuted: Schema.Boolean,
  desktopAvailable: Schema.Boolean,
  lowerThirdAvailable: Schema.Boolean,
  lowerThirdVisible: Schema.Boolean,
  lowerThirdName: Schema.String,
  lowerThirdRole: Schema.String,
  lowerThirdHold: Schema.Finite,
  chapterCount: Schema.Finite,
  lastChapter: Schema.String,
  error: Schema.String,
} as const

export const ObsState = Schema.Struct(ObsStateFields)
export type ObsState = typeof ObsState.Type

/** Fields owned by the Stream Mode machine. */
export const StreamModeStateFields = {
  streamModeActive: Schema.Boolean,
  streamModeMode: StreamModeMode,
  streamModeAutoActivate: Schema.Boolean,
  panicActive: Schema.Boolean,
  panicScene: Schema.String,
  cloakedRuleCount: Schema.Finite,
  cloakedWindowCount: Schema.Finite,
  focusedWindowCloaked: Schema.Boolean,
  dndActive: Schema.Boolean,
  stayAwakeActive: Schema.Boolean,
  barCloaked: Schema.Boolean,
} as const

export const StreamModeState = Schema.Struct(StreamModeStateFields)
export type StreamModeState = typeof StreamModeState.Type

export const BridgeState = Schema.Struct({ ...ObsStateFields, ...StreamModeStateFields })
export type BridgeState = typeof BridgeState.Type

export const StateMessage = Schema.Struct({ type: Schema.Literal("state"), state: BridgeState })

export const ActionMessage = Schema.Struct({
  type: Schema.Literal("action"),
  action: Schema.String,
  ok: Schema.Boolean,
  message: Schema.String,
  notify: Schema.Boolean,
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
export type ActionMessage = typeof ActionMessage.Type

export const OutboundMessage = Schema.Union([StateMessage, ActionMessage])
export type OutboundMessage = typeof OutboundMessage.Type

const outboundLine = Schema.fromJsonString(OutboundMessage)
export const encodeOutbound = Schema.encodeSync(outboundLine)

// --- Inbound commands -------------------------------------------------------

/**
 * One flat struct, like the Python bridge: unknown `cmd` values are answered
 * with an "Unknown command" action instead of being dropped.
 */
export const InboundCommand = Schema.Struct({
  cmd: Schema.String,
  notify: Schema.optionalKey(Schema.Boolean),
  muted: Schema.optionalKey(Schema.Boolean),
  sceneName: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Finite),
  chapterName: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  hold: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  open: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(Schema.String),
})
export type InboundCommand = typeof InboundCommand.Type

export const decodeInboundLine = Schema.decodeUnknownOption(Schema.fromJsonString(InboundCommand))

/** Commands that are handled by the Stream Mode machine. */
export const STREAM_MODE_COMMANDS = [
  "toggle_stream_mode",
  "set_stream_mode",
  "toggle_panic",
  "toggle_window_cloak",
  "hypr_reloaded",
] as const

// --- Privacy config: ~/.config/omarchy/obs-stream-privacy.json --------------

export const PrivacyConfig = Schema.Struct({
  /** `false` keeps Stream Mode off until the user turns it on manually. */
  autoActivate: Schema.optionalKey(Schema.Boolean),
  /** Cloak the Omarchy bar from screen share while Stream Mode is active. */
  cloakBar: Schema.optionalKey(Schema.Boolean),
  /** Extra layer-shell namespaces to cloak, matched literally. */
  extraLayers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Only cloak `extraLayers` and the bar. Skip the built-in overlay list. */
  disableDefaultLayers: Schema.optionalKey(Schema.Boolean),
  /** Extra window class regexes (RE2, matched case-insensitively and anchored). */
  extraWindowClasses: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Extra window title regexes (RE2, case-insensitive, unanchored). */
  extraWindowTitles: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Skip the built-in window class and title lists. */
  disableDefaultWindows: Schema.optionalKey(Schema.Boolean),
  /** Turn on Do Not Disturb while Stream Mode is active. */
  dnd: Schema.optionalKey(Schema.Boolean),
  /** Turn on stay-awake while Stream Mode is active. */
  stayAwake: Schema.optionalKey(Schema.Boolean),
  /** Turn off night light while Stream Mode is active. */
  disableNightlight: Schema.optionalKey(Schema.Boolean),
  /** Mute chat apps (Slack, Discord, ...) in PipeWire while Stream Mode is active. */
  muteChatAudio: Schema.optionalKey(Schema.Boolean),
  /** OBS scene used by the panic button. */
  panicScene: Schema.optionalKey(Schema.String),
  /** Duck OBS desktop audio while Hex dictation is recording. Defaults to `true`. */
  duckOnDictation: Schema.optionalKey(Schema.Boolean),
  /** Optional override for the OBS duck factor (0–1). Defaults to Hex's `recording_duck_volume`, then `0.2`. */
  duckVolume: Schema.optionalKey(Schema.Finite),
})
export type PrivacyConfig = typeof PrivacyConfig.Type

export const decodePrivacyConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(PrivacyConfig))

// --- Crash-recovery snapshot: ~/.local/state/omarchy/obs-stream-mode.json ----

export const RecoverySnapshot = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  /** Do Not Disturb was off before Stream Mode turned it on. */
  dnd: Schema.optionalKey(Schema.Struct({ priorOn: Schema.Boolean })),
  /** Stay-awake was off before Stream Mode turned it on. */
  stayAwake: Schema.optionalKey(Schema.Struct({ priorActive: Schema.Boolean })),
  /** Top bar was visible before Stream Mode hid it via `omarchy-toggle-bar`. */
  barHidden: Schema.optionalKey(Schema.Struct({ priorHidden: Schema.Boolean })),
  /** Night light state before Stream Mode switched it off. */
  nightlight: Schema.optionalKey(
    Schema.Struct({ priorEnabled: Schema.Boolean, temperature: Schema.NullOr(Schema.Finite) }),
  ),
  /** Chat sink-inputs that Stream Mode muted. */
  mutedSinkInputs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ index: Schema.Finite, app: Schema.String })),
  ),
  /** Names of Hyprland rules that Stream Mode enabled. */
  cloakRules: Schema.optionalKey(Schema.Array(Schema.String)),
  /** OBS desktop audio volume saved before Hex dictation ducked it. */
  desktopDuck: Schema.optionalKey(
    Schema.Struct({
      inputName: Schema.String,
      priorVolumeMul: Schema.Finite,
      duckedVolumeMul: Schema.Finite,
    }),
  ),
})
export type RecoverySnapshot = typeof RecoverySnapshot.Type

export const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(RecoverySnapshot))
export const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(RecoverySnapshot))

// --- Public Phase-2 status: ~/.local/state/omarchy/stream-mode.json ----------

export const StreamModeStatus = Schema.Struct({
  active: Schema.Boolean,
  mode: StreamModeMode,
  panicActive: Schema.Boolean,
  cloakedRuleCount: Schema.Finite,
  cloakedWindowCount: Schema.Finite,
  updatedAt: Schema.String,
})
export type StreamModeStatus = typeof StreamModeStatus.Type

export const encodeStatus = Schema.encodeSync(Schema.fromJsonString(StreamModeStatus))
export const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(StreamModeStatus))

// --- OBS WebSocket v5 -------------------------------------------------------

/** Lenient shape of the OBS server config file. Missing keys fall back to defaults. */
export const ObsWebSocketConfig = Schema.Struct({
  server_host: Schema.optionalKey(Schema.NullOr(Schema.String)),
  server_port: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  server_password: Schema.optionalKey(Schema.NullOr(Schema.String)),
  auth_required: Schema.optionalKey(Schema.Boolean),
  server_enabled: Schema.optionalKey(Schema.Boolean),
})
export const decodeObsConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ObsWebSocketConfig))

export const ObsEnvelope = Schema.Struct({
  op: Schema.Finite,
  d: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
export const decodeObsEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(ObsEnvelope))
