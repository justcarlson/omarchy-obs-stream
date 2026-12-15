/**
 * A real OBS WebSocket v5 server on a local port. The engine talks to it over a
 * real socket, so auth, framing and event handling are all exercised.
 */
import { createHash } from "node:crypto"
import { Effect } from "effect"

export const SECRET_PASSWORD = "s3cr3t-obs-test-pw-999"

const SCENES = ["[Helper]", "Main", "Screen + Cam", "Be Right Back", "<img src=x>UntrustedScene"]
const SALT = "test-salt-123"
const CHALLENGE = "test-challenge-456"

const sha256b64 = (value: string) => createHash("sha256").update(value).digest("base64")

export interface RecordedRequest {
  readonly type: string
  readonly data: Record<string, unknown>
}

export interface MockObsOptions {
  readonly password?: string
  readonly micName?: string
  readonly desktopName?: string
  readonly desktopMuted?: boolean
  readonly desktopVolumeMul?: number
  readonly streaming?: boolean
  readonly recording?: boolean
  readonly scene?: string
  /** Request types that answer with a failure status. */
  readonly failing?: ReadonlyArray<string>
  /** Request types that mutate OBS state then drop the client socket before replying. */
  readonly dropAfterRequest?: ReadonlyArray<string>
}

type Socket = Bun.ServerWebSocket<undefined>

export interface MockObs {
  readonly port: number
  /** Every request the engine sent, in order. */
  readonly requests: Array<RecordedRequest>
  /** Every raw text frame the engine sent, in order. */
  readonly frames: Array<string>
  readonly state: {
    scene: string
    micMuted: boolean
    desktopMuted: boolean
    desktopVolumeMul: number
    streaming: boolean
    recording: boolean
    recordPaused: boolean
    lowerThirdEnabled: boolean
    lowerThirdUrl: string
    identified: number
  }
  readonly requestsOf: (type: string) => ReadonlyArray<Record<string, unknown>>
  /** Push an OBS event to every identified client. */
  readonly pushEvent: (eventType: string, eventData: Record<string, unknown>) => void
  /** Simulate the user changing the OBS desktop volume slider. */
  readonly setDesktopVolume: (volumeMul: number) => void
  /** Change the stream state the way OBS does: set it and tell the clients. */
  readonly setStreaming: (active: boolean) => void
  readonly setRecording: (active: boolean) => void
  /** Drop every client connection but keep listening. */
  readonly dropClients: () => void
  readonly stop: () => void
}

export const startMockObs = (options: MockObsOptions = {}): MockObs => {
  const password = options.password ?? SECRET_PASSWORD
  const micName = options.micName ?? "Mic/Aux"
  const desktopName = options.desktopName ?? "Desktop Audio"
  const failing = new Set(options.failing ?? [])
  const dropAfter = new Set(options.dropAfterRequest ?? [])
  const clients = new Set<Socket>()
  const requests: Array<RecordedRequest> = []
  const frames: Array<string> = []
  const state = {
    scene: options.scene ?? "Main",
    micMuted: false,
    desktopMuted: options.desktopMuted ?? false,
    desktopVolumeMul: Math.fround(options.desktopVolumeMul ?? 1.0),
    streaming: options.streaming ?? false,
    recording: options.recording ?? false,
    recordPaused: false,
    lowerThirdEnabled: false,
    lowerThirdUrl: "file:///tmp/lower-third.html?name=Alex&role=Host&hold=1",
    identified: 0,
  }
  const identified = new WeakSet<Socket>()

  const send = (ws: Socket, value: unknown) => ws.send(JSON.stringify(value))
  const event = (eventType: string, eventData: Record<string, unknown>) => {
    for (const ws of clients) if (identified.has(ws)) send(ws, { op: 5, d: { eventType, eventData } })
  }

  const answer = (
    type: string,
    data: Record<string, unknown>,
  ): { ok: boolean; response: Record<string, unknown> } => {
    if (failing.has(type)) return { ok: false, response: {} }
    switch (type) {
      case "GetInputList":
        return {
          ok: true,
          response: {
            inputs: [
              { inputName: micName, unversionedInputKind: "pulse_input_capture" },
              { inputName: desktopName, unversionedInputKind: "pulse_output_capture" },
            ],
          },
        }
      case "GetSceneList":
        return {
          ok: true,
          response: {
            currentProgramSceneName: state.scene,
            scenes: SCENES.map((sceneName, sceneIndex) => ({ sceneIndex, sceneName })),
          },
        }
      case "GetStreamStatus":
        return {
          ok: true,
          response: {
            outputActive: state.streaming,
            outputReconnecting: false,
            outputTimecode: "00:02:15.100",
            outputSkippedFrames: 0,
            outputCongestion: 0,
          },
        }
      case "GetRecordStatus":
        return {
          ok: true,
          response: {
            outputActive: state.recording,
            outputPaused: state.recordPaused,
            outputTimecode: "00:05:30.200",
          },
        }
      case "GetInputMute":
        return {
          ok: true,
          response: { inputMuted: data["inputName"] === micName ? state.micMuted : state.desktopMuted },
        }
      case "ToggleInputMute": {
        const isMic = data["inputName"] === micName
        if (isMic) state.micMuted = !state.micMuted
        else state.desktopMuted = !state.desktopMuted
        const inputMuted = isMic ? state.micMuted : state.desktopMuted
        event("InputMuteStateChanged", { inputName: data["inputName"], inputMuted })
        return { ok: true, response: { inputMuted } }
      }
      case "SetInputMute": {
        const muted = data["inputMuted"] === true
        if (data["inputName"] === micName) state.micMuted = muted
        else state.desktopMuted = muted
        event("InputMuteStateChanged", { inputName: data["inputName"], inputMuted: muted })
        return { ok: true, response: {} }
      }
      case "GetInputVolume": {
        if (data["inputName"] !== desktopName && data["inputName"] !== micName) {
          return { ok: false, response: {} }
        }
        const mul = state.desktopVolumeMul
        return {
          ok: true,
          response: {
            inputVolumeMul: mul,
            inputVolumeDb: mul <= 0 ? -100 : 20 * Math.log10(mul),
          },
        }
      }
      case "SetInputVolume": {
        if (data["inputName"] !== desktopName && data["inputName"] !== micName) {
          return { ok: false, response: {} }
        }
        const raw = Number(data["inputVolumeMul"])
        if (!Number.isFinite(raw) || raw < 0) return { ok: false, response: {} }
        // OBS stores input volume as a 32-bit float; mirror that rounding in tests.
        state.desktopVolumeMul = Math.fround(raw)
        event("InputVolumeChanged", {
          inputName: data["inputName"],
          inputVolumeMul: state.desktopVolumeMul,
          inputVolumeDb: state.desktopVolumeMul <= 0 ? -100 : 20 * Math.log10(state.desktopVolumeMul),
        })
        return { ok: true, response: {} }
      }
      case "SetCurrentProgramScene":
        // Like OBS: a scene that does not exist is a failed request.
        if (!SCENES.includes(String(data["sceneName"]))) return { ok: false, response: {} }
        state.scene = String(data["sceneName"])
        event("CurrentProgramSceneChanged", { sceneName: state.scene })
        return { ok: true, response: {} }
      case "GetSceneItemList":
        return {
          ok: true,
          response: {
            sceneItems: [
              { sourceName: "Lower Third", sceneItemId: 7, sceneItemEnabled: state.lowerThirdEnabled },
            ],
          },
        }
      case "GetInputSettings":
        return { ok: true, response: { inputSettings: { url: state.lowerThirdUrl } } }
      case "SetInputSettings": {
        const settings = data["inputSettings"] as { url?: string } | undefined
        if (settings?.url !== undefined) state.lowerThirdUrl = settings.url
        return { ok: true, response: {} }
      }
      case "SetSceneItemEnabled":
        state.lowerThirdEnabled = data["sceneItemEnabled"] === true
        return { ok: true, response: {} }
      case "CreateRecordChapter":
        return { ok: true, response: {} }
      case "ToggleRecordPause":
        state.recordPaused = !state.recordPaused
        return { ok: true, response: { outputPaused: state.recordPaused } }
      case "ToggleStream":
        state.streaming = !state.streaming
        event("StreamStateChanged", {
          outputActive: state.streaming,
          outputState: "OBS_WEBSOCKET_OUTPUT_STARTED",
        })
        return { ok: true, response: { outputActive: state.streaming } }
      case "ToggleRecord":
        state.recording = !state.recording
        event("RecordStateChanged", {
          outputActive: state.recording,
          outputState: "OBS_WEBSOCKET_OUTPUT_STARTED",
        })
        return { ok: true, response: { outputActive: state.recording } }
      default:
        return { ok: true, response: {} }
    }
  }

  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, srv) => (srv.upgrade(request) ? undefined : new Response("not found", { status: 404 })),
    websocket: {
      open: (ws) => {
        clients.add(ws)
        send(ws, {
          op: 0,
          d: {
            obsWebSocketVersion: "5.5.0",
            rpcVersion: 1,
            ...(password !== "" ? { authentication: { salt: SALT, challenge: CHALLENGE } } : {}),
          },
        })
      },
      close: (ws) => {
        clients.delete(ws)
      },
      message: (ws, raw) => {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")
        frames.push(text)
        const message = JSON.parse(text) as { op: number; d: Record<string, unknown> }
        if (message.op === 1) {
          const secret = sha256b64(password + SALT)
          const expected = sha256b64(secret + CHALLENGE)
          if (password !== "" && message.d["authentication"] !== expected) {
            ws.close(4009, "Authentication failed")
            return
          }
          identified.add(ws)
          state.identified += 1
          send(ws, { op: 2, d: { negotiatedRpcVersion: 1 } })
          return
        }
        if (message.op !== 6 || !identified.has(ws)) return
        const type = String(message.d["requestType"])
        const data = (message.d["requestData"] ?? {}) as Record<string, unknown>
        requests.push({ type, data })
        const { ok, response } = answer(type, data)
        if (dropAfter.delete(type)) {
          ws.close(1001, "dropped before reply")
          return
        }
        send(ws, {
          op: 7,
          d: {
            requestType: type,
            requestId: message.d["requestId"],
            requestStatus: { result: ok, code: ok ? 100 : 600, comment: ok ? "" : "mock failure" },
            responseData: response,
          },
        })
      },
    },
  })

  return {
    port: server.port ?? 0,
    requests,
    frames,
    state,
    requestsOf: (type) => requests.filter((request) => request.type === type).map((request) => request.data),
    pushEvent: event,
    setDesktopVolume: (volumeMul) => {
      state.desktopVolumeMul = Math.fround(volumeMul)
      event("InputVolumeChanged", {
        inputName: desktopName,
        inputVolumeMul: state.desktopVolumeMul,
        inputVolumeDb: state.desktopVolumeMul <= 0 ? -100 : 20 * Math.log10(state.desktopVolumeMul),
      })
    },
    setStreaming: (active) => {
      state.streaming = active
      event("StreamStateChanged", {
        outputActive: active,
        outputState: active ? "OBS_WEBSOCKET_OUTPUT_STARTED" : "OBS_WEBSOCKET_OUTPUT_STOPPED",
      })
    },
    setRecording: (active) => {
      state.recording = active
      event("RecordStateChanged", {
        outputActive: active,
        outputState: active ? "OBS_WEBSOCKET_OUTPUT_STARTED" : "OBS_WEBSOCKET_OUTPUT_STOPPED",
      })
    },
    dropClients: () => {
      for (const ws of clients) ws.close(1001, "going away")
    },
    stop: () => {
      void server.stop(true)
    },
  }
}

/** A mock server that stops when the scope closes. */
export const mockObs = (options: MockObsOptions = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => startMockObs(options)),
    (server) => Effect.sync(server.stop),
  )
