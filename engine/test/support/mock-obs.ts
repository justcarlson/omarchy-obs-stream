/**
 * A real OBS WebSocket v5 server on a local port (zero external dependencies,
 * built on `node:http` + RFC 6455 framing). The engine talks to it over a real
 * socket, so auth, framing and event handling are all exercised.
 */
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { Effect, Match, Option, Schema } from "effect"

export const SECRET_PASSWORD = "s3cr3t-obs-test-pw-999"

const SCENES = ["[Helper]", "Main", "Screen + Cam", "Be Right Back", "<img src=x>UntrustedScene"]
const SALT = "test-salt-123"
const CHALLENGE = "test-challenge-456"
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const sha256b64 = (value: string) => createHash("sha256").update(value).digest("base64")

const ClientFrame = Schema.Struct({
  op: Schema.Finite,
  d: Schema.Record(Schema.String, Schema.Unknown),
})
const decodeClientFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ClientFrame))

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
  /** Request types that fail a specific number of times (when matching a predicate if provided) before succeeding. */
  readonly failHideCount?: number
  /** Fail `GetInputMute` for this many requests before returning authoritative state. */
  readonly failMuteCount?: number
  /** Override `GetSceneItemList` per scene name with custom source items. */
  readonly sceneItemsByScene?: Record<
    string,
    ReadonlyArray<{ sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }>
  >
  /** Delay replying to the next `SetInputSettings` request (mutable via `state`). */
  readonly delayNextSetInputSettingsMs?: number
  /** Request types that mutate OBS state then drop the client socket before replying. */
  readonly dropAfterRequest?: ReadonlyArray<string>
}

interface WsClient {
  readonly socket: Socket
  identified: boolean
  closed: boolean
}

const encodeWsFrame = (opcode: number, payload: Buffer): Buffer => {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65_536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

const closeFrame = (code: number, reason: string): Buffer => {
  const reasonBuf = Buffer.from(reason, "utf8")
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
  payload.writeUInt16BE(code, 0)
  reasonBuf.copy(payload, 2)
  return encodeWsFrame(0x8, payload)
}

export interface MockObs {
  readonly port: number
  readonly requests: Array<RecordedRequest>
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
    sceneItemsByScene: Map<
      string,
      Array<{ sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }>
    >
    remainingHideFailures: number
    remainingMuteFailures: number
    delayNextSetInputSettingsMs: number
  }
  readonly requestsOf: (type: string) => ReadonlyArray<Record<string, unknown>>
  readonly pushEvent: (eventType: string, eventData: Record<string, unknown>) => void
  readonly setDesktopVolume: (volumeMul: number) => void
  readonly setStreaming: (active: boolean) => void
  readonly setRecording: (active: boolean) => void
  readonly dropClients: () => void
  readonly stop: () => void
}

export const startMockObs = (options: MockObsOptions = {}): Effect.Effect<MockObs> =>
  Effect.callback<MockObs>((resume) => {
    const password = options.password ?? SECRET_PASSWORD
    const micName = options.micName ?? "Mic/Aux"
    const desktopName = options.desktopName ?? "Desktop Audio"
    const failing = new Set(options.failing ?? [])
    const dropAfter = new Set(options.dropAfterRequest ?? [])
    const clients = new Set<WsClient>()
    const requests: Array<RecordedRequest> = []
    const frames: Array<string> = []
    const sceneItemsByScene = new Map<
      string,
      Array<{ sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }>
    >()
    if (options.sceneItemsByScene !== undefined) {
      for (const [sceneName, items] of Object.entries(options.sceneItemsByScene)) {
        sceneItemsByScene.set(
          sceneName,
          items.map((item) => ({ ...item })),
        )
      }
    }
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
      sceneItemsByScene,
      remainingHideFailures: options.failHideCount ?? 0,
      remainingMuteFailures: options.failMuteCount ?? 0,
      delayNextSetInputSettingsMs: options.delayNextSetInputSettingsMs ?? 0,
    }

    const send = (client: WsClient, value: unknown) => {
      if (client.closed || client.socket.destroyed) return
      client.socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")))
    }
    const closeClient = (client: WsClient, code: number, reason: string) => {
      if (client.closed) return
      client.closed = true
      clients.delete(client)
      if (!client.socket.destroyed) {
        client.socket.write(closeFrame(code, reason))
        client.socket.end()
      }
    }
    const event = (eventType: string, eventData: Record<string, unknown>) => {
      for (const client of clients) {
        if (client.identified) send(client, { op: 5, d: { eventType, eventData } })
      }
    }

    const answer = (
      type: string,
      data: Record<string, unknown>,
    ): { ok: boolean; response: Record<string, unknown> } => {
      if (failing.has(type)) return { ok: false, response: {} }
      return Option.getOrElse(
        Match.value(type).pipe(
          Match.when("GetInputList", () => ({
            ok: true,
            response: {
              inputs: [
                { inputName: micName, unversionedInputKind: "pulse_input_capture" },
                { inputName: desktopName, unversionedInputKind: "pulse_output_capture" },
              ],
            },
          })),
          Match.when("GetSceneList", () => ({
            ok: true,
            response: {
              currentProgramSceneName: state.scene,
              scenes: SCENES.map((sceneName, sceneIndex) => ({ sceneIndex, sceneName })),
            },
          })),
          Match.when("GetStreamStatus", () => ({
            ok: true,
            response: {
              outputActive: state.streaming,
              outputReconnecting: false,
              outputTimecode: "00:02:15.100",
              outputSkippedFrames: 0,
              outputCongestion: 0,
            },
          })),
          Match.when("GetRecordStatus", () => ({
            ok: true,
            response: {
              outputActive: state.recording,
              outputPaused: state.recordPaused,
              outputTimecode: "00:05:30.200",
            },
          })),
          Match.when("GetInputMute", () => {
            if (state.remainingMuteFailures > 0) {
              state.remainingMuteFailures -= 1
              return { ok: false, response: {} }
            }
            return {
              ok: true,
              response: { inputMuted: data["inputName"] === micName ? state.micMuted : state.desktopMuted },
            }
          }),
          Match.when("ToggleInputMute", () => {
            const isMic = data["inputName"] === micName
            if (isMic) state.micMuted = !state.micMuted
            else state.desktopMuted = !state.desktopMuted
            const inputMuted = isMic ? state.micMuted : state.desktopMuted
            event("InputMuteStateChanged", { inputName: data["inputName"], inputMuted })
            return { ok: true, response: { inputMuted } }
          }),
          Match.when("SetInputMute", () => {
            const muted = data["inputMuted"] === true
            if (data["inputName"] === micName) state.micMuted = muted
            else state.desktopMuted = muted
            event("InputMuteStateChanged", { inputName: data["inputName"], inputMuted: muted })
            return { ok: true, response: {} }
          }),
          Match.when("GetInputVolume", () => {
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
          }),
          Match.when("SetInputVolume", () => {
            if (data["inputName"] !== desktopName && data["inputName"] !== micName) {
              return { ok: false, response: {} }
            }
            const raw = Number(data["inputVolumeMul"])
            if (!Number.isFinite(raw) || raw < 0) return { ok: false, response: {} }
            state.desktopVolumeMul = Math.fround(raw)
            event("InputVolumeChanged", {
              inputName: data["inputName"],
              inputVolumeMul: state.desktopVolumeMul,
              inputVolumeDb: state.desktopVolumeMul <= 0 ? -100 : 20 * Math.log10(state.desktopVolumeMul),
            })
            return { ok: true, response: {} }
          }),
          Match.when("SetCurrentProgramScene", () => {
            if (!SCENES.includes(String(data["sceneName"]))) return { ok: false, response: {} }
            state.scene = String(data["sceneName"])
            event("CurrentProgramSceneChanged", { sceneName: state.scene })
            return { ok: true, response: {} }
          }),
          Match.when("GetSceneItemList", () => {
            const sceneName = typeof data["sceneName"] === "string" ? data["sceneName"] : state.scene
            const custom = state.sceneItemsByScene.get(sceneName)
            if (custom !== undefined) {
              return { ok: true, response: { sceneItems: custom.map((item) => ({ ...item })) } }
            }
            return {
              ok: true,
              response: {
                sceneItems: [
                  { sourceName: "Lower Third", sceneItemId: 7, sceneItemEnabled: state.lowerThirdEnabled },
                ],
              },
            }
          }),
          Match.when("GetInputSettings", () => ({
            ok: true,
            response: { inputSettings: { url: state.lowerThirdUrl } },
          })),
          Match.when("SetInputSettings", () => {
            const settings = data["inputSettings"] as { url?: string } | undefined
            if (settings?.url !== undefined) state.lowerThirdUrl = settings.url
            return { ok: true, response: {} }
          }),
          Match.when("SetSceneItemEnabled", () => {
            const enabled = data["sceneItemEnabled"] === true
            if (!enabled && state.remainingHideFailures > 0) {
              state.remainingHideFailures -= 1
              return { ok: false, response: {} }
            }
            const sceneName = typeof data["sceneName"] === "string" ? data["sceneName"] : state.scene
            const itemId = Number(data["sceneItemId"])
            const custom = state.sceneItemsByScene.get(sceneName)
            if (custom !== undefined) {
              const found = custom.find((item) => item.sceneItemId === itemId)
              if (found === undefined) return { ok: false, response: {} }
              found.sceneItemEnabled = enabled
              if (found.sourceName === "Lower Third" && sceneName === state.scene) {
                state.lowerThirdEnabled = enabled
              }
              return { ok: true, response: {} }
            }
            state.lowerThirdEnabled = enabled
            return { ok: true, response: {} }
          }),
          Match.when("CreateRecordChapter", () => ({ ok: true, response: {} })),
          Match.when("ToggleRecordPause", () => {
            state.recordPaused = !state.recordPaused
            return { ok: true, response: { outputPaused: state.recordPaused } }
          }),
          Match.when("ToggleStream", () => {
            state.streaming = !state.streaming
            event("StreamStateChanged", {
              outputActive: state.streaming,
              outputState: "OBS_WEBSOCKET_OUTPUT_STARTED",
            })
            return { ok: true, response: { outputActive: state.streaming } }
          }),
          Match.when("ToggleRecord", () => {
            state.recording = !state.recording
            event("RecordStateChanged", {
              outputActive: state.recording,
              outputState: "OBS_WEBSOCKET_OUTPUT_STARTED",
            })
            return { ok: true, response: { outputActive: state.recording } }
          }),
          Match.option,
        ),
        () => ({ ok: true, response: {} }),
      )
    }

    const handleMessage = (client: WsClient, text: string) => {
      frames.push(text)
      const parsed = decodeClientFrame(text)
      if (Option.isNone(parsed)) return
      const message = parsed.value
      if (message.op === 1) {
        const secret = sha256b64(password + SALT)
        const expected = sha256b64(secret + CHALLENGE)
        if (password !== "" && message.d["authentication"] !== expected) {
          closeClient(client, 4009, "Authentication failed")
          return
        }
        client.identified = true
        state.identified += 1
        send(client, { op: 2, d: { negotiatedRpcVersion: 1 } })
        return
      }
      if (message.op !== 6 || !client.identified) return
      const type = String(message.d["requestType"])
      const data = (message.d["requestData"] ?? {}) as Record<string, unknown>
      requests.push({ type, data })
      const { ok, response } = answer(type, data)
      if (dropAfter.delete(type)) {
        closeClient(client, 1001, "dropped before reply")
        return
      }
      const reply = {
        op: 7,
        d: {
          requestType: type,
          requestId: message.d["requestId"],
          requestStatus: { result: ok, code: ok ? 100 : 600, comment: ok ? "" : "mock failure" },
          responseData: response,
        },
      }
      if (type === "SetInputSettings" && state.delayNextSetInputSettingsMs > 0) {
        const delayMs = state.delayNextSetInputSettingsMs
        state.delayNextSetInputSettingsMs = 0
        setTimeout(() => send(client, reply), delayMs)
        return
      }
      send(client, reply)
    }

    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end("not found")
    })

    server.on("upgrade", (req, rawSocket, head) => {
      const socket = rawSocket as Socket
      const keyHeader = req.headers["sec-websocket-key"]
      const key = Array.isArray(keyHeader) ? (keyHeader[0] ?? "") : (keyHeader ?? "")
      const accept = createHash("sha1")
        .update(key + WS_GUID)
        .digest("base64")
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      const client: WsClient = { socket, identified: false, closed: false }
      clients.add(client)
      send(client, {
        op: 0,
        d: {
          obsWebSocketVersion: "5.5.0",
          rpcVersion: 1,
          ...(password !== "" ? { authentication: { salt: SALT, challenge: CHALLENGE } } : {}),
        },
      })

      let buf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
      const drainFrames = () => {
        while (buf.length >= 2) {
          const b0 = buf[0] ?? 0
          const b1 = buf[1] ?? 0
          const opcode = b0 & 0x0f
          const masked = (b1 & 0x80) !== 0
          let length = b1 & 0x7f
          let pos = 2
          if (length === 126) {
            if (buf.length < pos + 2) return
            length = buf.readUInt16BE(pos)
            pos += 2
          } else if (length === 127) {
            if (buf.length < pos + 8) return
            length = Number(buf.readBigUInt64BE(pos))
            pos += 8
          }
          const maskLen = masked ? 4 : 0
          if (buf.length < pos + maskLen + length) return
          const mask = masked ? buf.subarray(pos, pos + 4) : undefined
          pos += maskLen
          const payload = Buffer.from(buf.subarray(pos, pos + length))
          buf = buf.subarray(pos + length)
          if (mask !== undefined) {
            for (let index = 0; index < payload.length; index++) {
              payload[index] = (payload[index] ?? 0) ^ (mask[index & 3] ?? 0)
            }
          }
          if (opcode === 0x8) {
            closeClient(client, 1000, "closed")
            return
          }
          if (opcode === 0x9) {
            if (!client.closed && !client.socket.destroyed) client.socket.write(encodeWsFrame(0xa, payload))
            continue
          }
          if (opcode === 0x1) {
            handleMessage(client, payload.toString("utf8"))
          }
        }
      }

      socket.on("data", (chunk: Buffer) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
        drainFrames()
      })
      socket.on("close", () => {
        client.closed = true
        clients.delete(client)
      })
      socket.on("error", () => {
        client.closed = true
        clients.delete(client)
      })
      drainFrames()
    })

    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resume(
        Effect.succeed({
          port: address.port,
          requests,
          frames,
          state,
          requestsOf: (type) =>
            requests.filter((request) => request.type === type).map((request) => request.data),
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
            for (const client of clients) closeClient(client, 1001, "going away")
          },
          stop: () => {
            for (const client of clients) {
              client.closed = true
              client.socket.destroy()
            }
            clients.clear()
            server.close()
          },
        }),
      )
    })
  })

/** A mock server that stops when the scope closes. */
export const mockObs = (options: MockObsOptions = {}) =>
  Effect.acquireRelease(startMockObs(options), (server) => Effect.sync(server.stop))
