#!/usr/bin/env python3
"""Self-contained OBS WebSocket v5 bridge for the io.github.justcarlson.obs-stream Omarchy plugin.

Zero external dependencies (Python 3 stdlib only). Reads host/port/password from
OBS Studio's own obs-websocket config.json in memory and never prints or logs secrets.

Modes:
  obs-bridge.py --watch       Persistent NDJSON event + command daemon (stdin/stdout)
  obs-bridge.py --status      One-shot read-only state snapshot (JSON on stdout)
"""

import argparse
import base64
import hashlib
import json
import os
import select
import signal
import socket
import struct
import sys
import time
import urllib.parse

MAX_SCENES = 64
MAX_STR_LEN = 160
EVENT_SUBSCRIPTIONS = 1 | 4 | 8 | 64 | 128  # General | Scenes | Inputs | Outputs | SceneItems
CONFIG_CANDIDATES = (
    "~/.config/obs-studio/plugin_config/obs-websocket/config.json",
    "~/.var/app/com.obsproject.Studio/config/obs-studio/plugin_config/obs-websocket/config.json",
)
MIC_KINDS = ("pulse_input_capture", "alsa_input_capture", "pipewire_input_capture", "jack_output_capture")
DESKTOP_KINDS = ("pulse_output_capture", "pipewire_output_capture")


def clean_str(val, limit=MAX_STR_LEN):
    if val is None:
        return ""
    s = "".join(" " if ord(c) < 32 or ord(c) == 127 else c for c in str(val))
    return s.strip()[:limit]


def compact_timecode(tc):
    s = clean_str(tc, 32)
    if not s:
        return "00:00"
    main = s.split(".")[0]
    parts = main.split(":")
    if len(parts) == 3:
        try:
            h, m, sec = int(parts[0]), int(parts[1]), int(parts[2])
            if h > 0:
                return f"{h}:{m:02d}:{sec:02d}"
            return f"{m:02d}:{sec:02d}"
        except ValueError:
            pass
    return main or "00:00"


def load_ws_config():
    override = os.environ.get("OBS_WS_CONFIG")
    paths = [override] if override else [os.path.expanduser(p) for p in CONFIG_CANDIDATES]
    for p in paths:
        if not p or not os.path.isfile(p):
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            return {
                "host": str(cfg.get("server_host") or "127.0.0.1"),
                "port": int(cfg.get("server_port") or 4455),
                "password": str(cfg.get("server_password") or ""),
                "auth_required": bool(cfg.get("auth_required", True)),
                "enabled": bool(cfg.get("server_enabled", True)),
            }
        except Exception:
            continue
    return {
        "host": "127.0.0.1",
        "port": 4455,
        "password": "",
        "auth_required": False,
        "enabled": True,
    }


def make_auth_token(password, salt, challenge):
    secret = base64.b64encode(hashlib.sha256((password + salt).encode("utf-8")).digest()).decode("ascii")
    return base64.b64encode(hashlib.sha256((secret + challenge).encode("utf-8")).digest()).decode("ascii")


class WebSocketError(Exception):
    pass


class SimpleWSClient:
    """Minimal RFC 6455 client over blocking/non-blocking TCP socket."""

    def __init__(self):
        self.sock = None
        self._buf = bytearray()
        self._frag_opcode = None
        self._frag_data = bytearray()

    def fileno(self):
        return self.sock.fileno() if self.sock else -1

    def connected(self):
        return self.sock is not None

    def close(self):
        if self.sock is not None:
            try:
                self._send_frame(0x8, b"")
            except Exception:
                pass
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None
        self._buf.clear()
        self._frag_opcode = None
        self._frag_data.clear()

    def connect(self, host, port, timeout=2.0):
        self.close()
        s = socket.create_connection((host, port), timeout=timeout)
        s.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET / HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        s.sendall(req)

        header_buf = bytearray()
        while b"\r\n\r\n" not in header_buf:
            chunk = s.recv(4096)
            if not chunk:
                s.close()
                raise WebSocketError("Connection closed during handshake")
            header_buf.extend(chunk)
            if len(header_buf) > 16384:
                s.close()
                raise WebSocketError("Handshake response too large")

        sep = header_buf.index(b"\r\n\r\n")
        head = header_buf[:sep].decode("iso-8859-1", errors="replace")
        rest = header_buf[sep + 4 :]
        status_line = head.splitlines()[0] if head else ""
        if "101" not in status_line:
            s.close()
            raise WebSocketError(f"Handshake rejected: {clean_str(status_line, 80)}")

        expected = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected not in head:
            s.close()
            raise WebSocketError("Invalid Sec-WebSocket-Accept")

        self.sock = s
        if rest:
            self._buf.extend(rest)

    def _send_frame(self, opcode, payload):
        if self.sock is None:
            raise WebSocketError("Not connected")
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x80 | (opcode & 0x0F)])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj):
        self._send_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def recv_more(self):
        if self.sock is None:
            raise WebSocketError("Not connected")
        chunk = self.sock.recv(65536)
        if not chunk:
            raise WebSocketError("Peer closed connection")
        self._buf.extend(chunk)

    def pop_messages(self):
        """Parse all complete frames currently in _buf; return list of decoded JSON dicts."""
        msgs = []
        while True:
            if len(self._buf) < 2:
                break
            b0, b1 = self._buf[0], self._buf[1]
            fin = (b0 & 0x80) != 0
            opcode = b0 & 0x0F
            masked = (b1 & 0x80) != 0
            length = b1 & 0x7F
            pos = 2
            if length == 126:
                if len(self._buf) < pos + 2:
                    break
                length = struct.unpack("!H", self._buf[pos : pos + 2])[0]
                pos += 2
            elif length == 127:
                if len(self._buf) < pos + 8:
                    break
                length = struct.unpack("!Q", self._buf[pos : pos + 8])[0]
                pos += 8
            if length > 8 * 1024 * 1024:
                raise WebSocketError("Frame too large")
            mask_key = b""
            if masked:
                if len(self._buf) < pos + 4:
                    break
                mask_key = bytes(self._buf[pos : pos + 4])
                pos += 4
            if len(self._buf) < pos + length:
                break
            payload = bytes(self._buf[pos : pos + length])
            del self._buf[: pos + length]
            if masked:
                payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                raise WebSocketError("WebSocket closed by server")
            elif opcode == 0x9:  # Ping
                self._send_frame(0xA, payload)
                continue
            elif opcode == 0xA:  # Pong
                continue
            elif opcode in (0x1, 0x2):
                if fin:
                    if opcode == 0x1:
                        try:
                            msgs.append(json.loads(payload.decode("utf-8", errors="replace")))
                        except ValueError:
                            pass
                else:
                    self._frag_opcode = opcode
                    self._frag_data = bytearray(payload)
            elif opcode == 0x0:
                if self._frag_opcode is not None:
                    self._frag_data.extend(payload)
                    if fin:
                        if self._frag_opcode == 0x1:
                            try:
                                msgs.append(json.loads(self._frag_data.decode("utf-8", errors="replace")))
                            except ValueError:
                                pass
                        self._frag_opcode = None
                        self._frag_data.clear()
        return msgs

    def recv_json_blocking(self, timeout=3.0):
        deadline = time.monotonic() + timeout
        while True:
            msgs = self.pop_messages()
            if msgs:
                return msgs
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise WebSocketError("Timed out waiting for OBS response")
            self.sock.settimeout(rem)
            self.recv_more()


class OBSBridge:
    def __init__(self, mic_input="", desktop_input="", lower_third_source="Lower Third"):
        self.ws = SimpleWSClient()
        self.configured_mic = clean_str(mic_input, 120)
        self.configured_desktop = clean_str(desktop_input, 120)
        self.mic_input = self.configured_mic or "Mic"
        self.desktop_input = self.configured_desktop or "Desktop Audio"
        self.lower_third_source = clean_str(lower_third_source, 120) or "Lower Third"
        self.req_seq = 0
        self.pending = {}
        self.event_queue = []
        self.panel_open = False
        self.auto_hide_at = None
        self.auto_hide_scene = None
        self.auto_hide_item_id = None
        self.last_status_poll = 0.0
        self.last_reconnect_try = 0.0
        self.lower_third_item_id = None
        self.lower_third_url_base = ""
        self.state = self._empty_state()

    def _empty_state(self):
        return {
            "connected": False,
            "streaming": False,
            "streamReconnecting": False,
            "streamTimecode": "00:00",
            "streamSkippedFrames": 0,
            "streamCongestion": 0.0,
            "recording": False,
            "recordPaused": False,
            "recordTimecode": "00:00",
            "currentScene": "",
            "scenes": [],
            "micMuted": False,
            "micAvailable": False,
            "desktopMuted": False,
            "desktopAvailable": False,
            "lowerThirdAvailable": False,
            "lowerThirdVisible": False,
            "lowerThirdName": "",
            "lowerThirdRole": "",
            "lowerThirdHold": 8,
            "chapterCount": 0,
            "lastChapter": "",
            "error": "",
        }

    def emit(self, msg):
        sys.stdout.write(json.dumps(msg, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    def emit_state(self):
        self.emit({"type": "state", "state": self.state})

    def emit_action(self, action, ok, message="", data=None, notify=False):
        payload = {
            "type": "action",
            "action": clean_str(action, 48),
            "ok": bool(ok),
            "message": clean_str(message, 160),
            "notify": bool(notify),
        }
        if data is not None:
            payload["data"] = data
        self.emit(payload)

    def _next_id(self):
        self.req_seq += 1
        return f"r{self.req_seq}"

    def connect_and_identify(self):
        cfg = load_ws_config()
        if not cfg["enabled"]:
            self.state = self._empty_state()
            self.state["error"] = "OBS WebSocket server disabled in OBS settings"
            return False

        self.ws.connect(cfg["host"], cfg["port"], timeout=2.0)
        msgs = self.ws.recv_json_blocking(timeout=3.0)
        hello = next((m for m in msgs if m.get("op") == 0), None)
        if not hello:
            raise WebSocketError("Did not receive OBS Hello")

        identify_data = {
            "rpcVersion": 1,
            "eventSubscriptions": EVENT_SUBSCRIPTIONS,
        }
        auth_info = (hello.get("d") or {}).get("authentication")
        if auth_info:
            identify_data["authentication"] = make_auth_token(
                cfg["password"],
                str(auth_info.get("salt") or ""),
                str(auth_info.get("challenge") or ""),
            )
        self.ws.send_json({"op": 1, "d": identify_data})

        deadline = time.monotonic() + 3.0
        identified = any(m.get("op") == 2 for m in msgs)
        while not identified:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise WebSocketError("OBS WebSocket authentication failed or timed out")
            more = self.ws.recv_json_blocking(timeout=rem)
            for m in more:
                if m.get("op") == 2:
                    identified = True
                elif m.get("op") == 5:
                    self.event_queue.append(m)

        self.state["connected"] = True
        self.state["error"] = ""
        self.sync_full_state()
        return True

    def disconnect(self, error=""):
        self.ws.close()
        self.pending.clear()
        self.lower_third_item_id = None
        self.auto_hide_at = None
        was_connected = self.state["connected"]
        old_err = self.state["error"]
        self.state = self._empty_state()
        self.state["error"] = clean_str(error, 120)
        if was_connected or old_err != self.state["error"]:
            self.emit_state()

    def request(self, req_type, req_data=None, timeout=3.0):
        if not self.ws.connected():
            raise WebSocketError("OBS not connected")
        rid = self._next_id()
        d = {"requestType": req_type, "requestId": rid}
        if req_data:
            d["requestData"] = req_data
        self.ws.send_json({"op": 6, "d": d})

        deadline = time.monotonic() + timeout
        while True:
            if rid in self.pending:
                resp = self.pending.pop(rid)
                status = resp.get("requestStatus") or {}
                if not status.get("result"):
                    code = status.get("code", "")
                    comment = clean_str(status.get("comment") or "", 120)
                    raise RuntimeError(f"{req_type} failed ({code}): {comment}".strip(": "))
                return resp.get("responseData") or {}

            rem = deadline - time.monotonic()
            if rem <= 0:
                raise WebSocketError(f"Timeout waiting for {req_type}")
            msgs = self.ws.recv_json_blocking(timeout=rem)
            for m in msgs:
                op = m.get("op")
                if op == 7:
                    rd = m.get("d") or {}
                    self.pending[rd.get("requestId")] = rd
                elif op == 5:
                    self.event_queue.append(m)

    def _resolve_audio_inputs(self):
        """Resolve Mic and Desktop Audio inputs, auto-detecting stock OBS names when unset."""
        inputs = []
        try:
            inputs = self.request("GetInputList").get("inputs") or []
        except Exception:
            inputs = []

        names = [clean_str(i.get("inputName") or "", 120) for i in inputs]

        if self.configured_mic:
            self.mic_input = self.configured_mic
        else:
            found_mic = None
            for cand in ("Mic", "Mic/Aux", "Microphone"):
                if cand in names:
                    found_mic = cand
                    break
            if not found_mic:
                for i in inputs:
                    kind = str(i.get("unversionedInputKind") or i.get("inputKind") or "")
                    if kind in MIC_KINDS:
                        found_mic = clean_str(i.get("inputName") or "", 120)
                        break
            self.mic_input = found_mic or "Mic"

        if self.configured_desktop:
            self.desktop_input = self.configured_desktop
        else:
            found_desk = None
            for cand in ("Desktop Audio", "Desktop Audio 2"):
                if cand in names:
                    found_desk = cand
                    break
            if not found_desk:
                for i in inputs:
                    kind = str(i.get("unversionedInputKind") or i.get("inputKind") or "")
                    if kind in DESKTOP_KINDS:
                        found_desk = clean_str(i.get("inputName") or "", 120)
                        break
            self.desktop_input = found_desk or "Desktop Audio"

    def _parse_scenes(self, data):
        cur = clean_str(data.get("currentProgramSceneName") or "")
        raw_scenes = data.get("scenes") or []
        ordered = sorted(raw_scenes, key=lambda x: int(x.get("sceneIndex", 0)))
        scenes = []
        for s in ordered:
            name = clean_str(s.get("sceneName") or "")
            if not name:
                continue
            if name.startswith("[") and name.endswith("]"):
                continue  # hide nested helper scenes like [Cam Frame], [Cam Circle]
            scenes.append(name)
            if len(scenes) >= MAX_SCENES:
                break
        if cur and cur not in scenes and not (cur.startswith("[") and cur.endswith("]")):
            scenes.insert(0, cur)
        self.state["currentScene"] = cur
        self.state["scenes"] = scenes

    def _sync_lower_third_for_scene(self, scene_name):
        self.lower_third_item_id = None
        self.state["lowerThirdAvailable"] = False
        self.state["lowerThirdVisible"] = False
        if not scene_name:
            return
        try:
            items = self.request("GetSceneItemList", {"sceneName": scene_name}).get("sceneItems") or []
            for it in items:
                if it.get("sourceName") == self.lower_third_source:
                    self.lower_third_item_id = it.get("sceneItemId")
                    self.state["lowerThirdAvailable"] = True
                    self.state["lowerThirdVisible"] = bool(it.get("sceneItemEnabled"))
                    break
        except Exception:
            pass

    def _sync_lower_third_settings(self):
        try:
            res = self.request("GetInputSettings", {"inputName": self.lower_third_source})
            url = str((res.get("inputSettings") or {}).get("url") or "")
            if url:
                parsed = urllib.parse.urlsplit(url)
                self.lower_third_url_base = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, "", ""))
                q = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
                if "name" in q and q["name"]:
                    self.state["lowerThirdName"] = clean_str(q["name"][0], 80)
                if "role" in q and q["role"]:
                    self.state["lowerThirdRole"] = clean_str(q["role"][0], 100)
                if "hold" in q and q["hold"]:
                    try:
                        h = float(q["hold"][0])
                        if 1 <= h <= 60:
                            self.state["lowerThirdHold"] = h
                    except ValueError:
                        pass
        except Exception:
            pass

    def sync_output_status(self):
        st = self.request("GetStreamStatus")
        self.state["streaming"] = bool(st.get("outputActive"))
        self.state["streamReconnecting"] = bool(st.get("outputReconnecting"))
        self.state["streamTimecode"] = compact_timecode(st.get("outputTimecode"))
        self.state["streamSkippedFrames"] = int(st.get("outputSkippedFrames") or 0)
        self.state["streamCongestion"] = round(float(st.get("outputCongestion") or 0.0), 3)

        rec = self.request("GetRecordStatus")
        was_rec = self.state["recording"]
        self.state["recording"] = bool(rec.get("outputActive"))
        self.state["recordPaused"] = bool(rec.get("outputPaused"))
        self.state["recordTimecode"] = compact_timecode(rec.get("outputTimecode"))
        if was_rec and not self.state["recording"]:
            self.state["chapterCount"] = 0
            self.state["lastChapter"] = ""

    def sync_full_state(self):
        scenes_data = self.request("GetSceneList")
        self._parse_scenes(scenes_data)
        self.sync_output_status()
        self._resolve_audio_inputs()

        try:
            m = self.request("GetInputMute", {"inputName": self.mic_input})
            self.state["micAvailable"] = True
            self.state["micMuted"] = bool(m.get("inputMuted"))
        except Exception:
            self.state["micAvailable"] = False

        try:
            d = self.request("GetInputMute", {"inputName": self.desktop_input})
            self.state["desktopAvailable"] = True
            self.state["desktopMuted"] = bool(d.get("inputMuted"))
        except Exception:
            self.state["desktopAvailable"] = False

        self._sync_lower_third_for_scene(self.state["currentScene"])
        self._sync_lower_third_settings()
        self.last_status_poll = time.monotonic()

    def handle_event(self, msg):
        d = msg.get("d") or {}
        etype = d.get("eventType")
        ed = d.get("eventData") or {}
        changed = False

        if etype == "ExitStarted":
            self.disconnect("")
            return
        elif etype == "InputMuteStateChanged":
            name = ed.get("inputName")
            muted = bool(ed.get("inputMuted"))
            if name == self.mic_input:
                self.state["micAvailable"] = True
                self.state["micMuted"] = muted
                changed = True
            elif name == self.desktop_input:
                self.state["desktopAvailable"] = True
                self.state["desktopMuted"] = muted
                changed = True
        elif etype == "CurrentProgramSceneChanged":
            scene = clean_str(ed.get("sceneName") or "")
            self.state["currentScene"] = scene
            self._sync_lower_third_for_scene(scene)
            changed = True
        elif etype == "SceneListChanged":
            try:
                self._parse_scenes(self.request("GetSceneList"))
                changed = True
            except Exception:
                pass
        elif etype == "StreamStateChanged":
            self.state["streaming"] = bool(ed.get("outputActive"))
            obs_state = str(ed.get("outputState") or "")
            self.state["streamReconnecting"] = "RECONNECT" in obs_state
            if not self.state["streaming"]:
                self.state["streamTimecode"] = "00:00"
                self.state["streamSkippedFrames"] = 0
                self.state["streamCongestion"] = 0.0
            changed = True
        elif etype == "RecordStateChanged":
            was_rec = self.state["recording"]
            self.state["recording"] = bool(ed.get("outputActive"))
            obs_state = str(ed.get("outputState") or "")
            self.state["recordPaused"] = "PAUSED" in obs_state
            if was_rec and not self.state["recording"]:
                self.state["recordTimecode"] = "00:00"
                self.state["chapterCount"] = 0
                self.state["lastChapter"] = ""
            changed = True
        elif etype == "SceneItemEnableStateChanged":
            if (
                ed.get("sceneName") == self.state["currentScene"]
                and self.lower_third_item_id is not None
                and ed.get("sceneItemId") == self.lower_third_item_id
            ):
                self.state["lowerThirdVisible"] = bool(ed.get("sceneItemEnabled"))
                changed = True

        if changed:
            self.emit_state()

    def drain_events(self):
        while self.event_queue:
            ev = self.event_queue.pop(0)
            self.handle_event(ev)

    def handle_command(self, cmd_obj):
        action = str(cmd_obj.get("cmd") or "").strip()
        notify = bool(cmd_obj.get("notify", False))

        if action == "set_panel_open":
            self.panel_open = bool(cmd_obj.get("open", False))
            if self.panel_open:
                if not self.ws.connected():
                    self.try_connect(force=True)
                else:
                    try:
                        self.sync_full_state()
                        self.emit_state()
                    except Exception:
                        self.disconnect("")
            return

        if action == "refresh":
            if not self.ws.connected():
                ok = self.try_connect(force=True)
                self.emit_action(action, ok, "" if ok else "OBS not running", notify=notify)
            else:
                try:
                    self.sync_full_state()
                    self.emit_state()
                    self.emit_action(action, True, "Refreshed", notify=False)
                except Exception as e:
                    self.disconnect(str(e))
                    self.emit_action(action, False, str(e), notify=notify)
            return

        if not self.ws.connected():
            if not self.try_connect(force=True):
                self.emit_action(action, False, "OBS not running", notify=notify)
                return

        try:
            if action == "toggle_mic":
                res = self.request("ToggleInputMute", {"inputName": self.mic_input})
                muted = bool(res.get("inputMuted"))
                self.state["micAvailable"] = True
                self.state["micMuted"] = muted
                self.emit_state()
                self.emit_action(action, True, "muted" if muted else "live", {"micMuted": muted}, notify=notify)

            elif action == "set_mic_mute":
                muted = bool(cmd_obj.get("muted", True))
                self.request("SetInputMute", {"inputName": self.mic_input, "inputMuted": muted})
                self.state["micAvailable"] = True
                self.state["micMuted"] = muted
                self.emit_state()
                self.emit_action(action, True, "muted" if muted else "live", {"micMuted": muted}, notify=notify)

            elif action == "toggle_desktop_mute":
                res = self.request("ToggleInputMute", {"inputName": self.desktop_input})
                muted = bool(res.get("inputMuted"))
                self.state["desktopAvailable"] = True
                self.state["desktopMuted"] = muted
                self.emit_state()
                self.emit_action(action, True, "muted" if muted else "live", {"desktopMuted": muted}, notify=notify)

            elif action == "switch_scene":
                target = clean_str(cmd_obj.get("sceneName") or "")
                if not target:
                    raise RuntimeError("No scene specified")
                self.request("SetCurrentProgramScene", {"sceneName": target})
                self.state["currentScene"] = target
                self._sync_lower_third_for_scene(target)
                self.emit_state()
                self.emit_action(action, True, target, {"sceneName": target}, notify=notify)

            elif action == "cycle_scene":
                scenes = self.state["scenes"]
                if not scenes:
                    raise RuntimeError("No scenes available")
                direction = 1 if int(cmd_obj.get("direction", 1)) >= 0 else -1
                cur = self.state["currentScene"]
                idx = scenes.index(cur) if cur in scenes else -1
                nxt = scenes[(idx + direction) % len(scenes)]
                self.request("SetCurrentProgramScene", {"sceneName": nxt})
                self.state["currentScene"] = nxt
                self._sync_lower_third_for_scene(nxt)
                self.emit_state()
                self.emit_action(action, True, nxt, {"sceneName": nxt}, notify=notify)

            elif action == "toggle_stream":
                res = self.request("ToggleStream")
                active = bool(res.get("outputActive"))
                self.state["streaming"] = active
                self.emit_state()
                self.emit_action(action, True, "started" if active else "stopped", {"streaming": active}, notify=notify)

            elif action == "toggle_record":
                res = self.request("ToggleRecord")
                active = bool(res.get("outputActive"))
                self.state["recording"] = active
                if not active:
                    self.state["recordPaused"] = False
                    self.state["chapterCount"] = 0
                    self.state["lastChapter"] = ""
                self.emit_state()
                self.emit_action(action, True, "started" if active else "stopped", {"recording": active}, notify=notify)

            elif action == "toggle_record_pause":
                res = self.request("ToggleRecordPause")
                paused = bool(res.get("outputPaused"))
                self.state["recordPaused"] = paused
                self.emit_state()
                self.emit_action(action, True, "paused" if paused else "resumed", {"recordPaused": paused}, notify=notify)

            elif action == "create_chapter":
                if not self.state["recording"]:
                    raise RuntimeError("Not currently recording")
                name = clean_str(cmd_obj.get("chapterName") or "", 100)
                req_data = {"chapterName": name} if name else {}
                self.request("CreateRecordChapter", req_data)
                self.state["chapterCount"] = int(self.state["chapterCount"]) + 1
                label = name if name else f"Chapter {self.state['chapterCount']} ({self.state['recordTimecode']})"
                self.state["lastChapter"] = label
                self.emit_state()
                self.emit_action(action, True, label, {"chapterName": name, "label": label}, notify=notify)

            elif action == "trigger_lower_third":
                scene = self.state["currentScene"]
                if self.lower_third_item_id is None:
                    self._sync_lower_third_for_scene(scene)
                if self.lower_third_item_id is None:
                    raise RuntimeError(f"Current scene has no {self.lower_third_source} source")

                new_name = cmd_obj.get("name")
                new_role = cmd_obj.get("role")
                new_hold = cmd_obj.get("hold")
                if self.lower_third_url_base and (new_name is not None or new_role is not None or new_hold is not None):
                    n_val = clean_str(new_name, 80) if new_name is not None else self.state["lowerThirdName"]
                    r_val = clean_str(new_role, 100) if new_role is not None else self.state["lowerThirdRole"]
                    h_val = self.state["lowerThirdHold"]
                    if new_hold is not None:
                        try:
                            hf = float(new_hold)
                            if 1 <= hf <= 60:
                                h_val = hf
                        except ValueError:
                            pass
                    qs = urllib.parse.urlencode(
                        {"name": n_val, "role": r_val, "hold": str(int(h_val) if float(h_val).is_integer() else h_val)},
                        quote_via=urllib.parse.quote,
                    )
                    self.request(
                        "SetInputSettings",
                        {
                            "inputName": self.lower_third_source,
                            "inputSettings": {"url": f"{self.lower_third_url_base}?{qs}"},
                            "overlay": True,
                        },
                    )
                    self.state["lowerThirdName"] = n_val
                    self.state["lowerThirdRole"] = r_val
                    self.state["lowerThirdHold"] = h_val

                if self.state["lowerThirdVisible"]:
                    self.request(
                        "SetSceneItemEnabled",
                        {
                            "sceneName": scene,
                            "sceneItemId": self.lower_third_item_id,
                            "sceneItemEnabled": False,
                        },
                    )
                    time.sleep(0.12)

                self.request(
                    "SetSceneItemEnabled",
                    {
                        "sceneName": scene,
                        "sceneItemId": self.lower_third_item_id,
                        "sceneItemEnabled": True,
                    },
                )
                self.state["lowerThirdVisible"] = True
                hold = float(self.state.get("lowerThirdHold") or 8)
                self.auto_hide_at = time.monotonic() + hold + 1.2
                self.auto_hide_scene = scene
                self.auto_hide_item_id = self.lower_third_item_id
                self.emit_state()
                self.emit_action(action, True, "shown", {"visible": True}, notify=notify)

            elif action == "hide_lower_third":
                scene = self.state["currentScene"]
                if self.lower_third_item_id is None:
                    self._sync_lower_third_for_scene(scene)
                if self.lower_third_item_id is not None:
                    self.request(
                        "SetSceneItemEnabled",
                        {
                            "sceneName": scene,
                            "sceneItemId": self.lower_third_item_id,
                            "sceneItemEnabled": False,
                        },
                    )
                self.auto_hide_at = None
                self.state["lowerThirdVisible"] = False
                self.emit_state()
                self.emit_action(action, True, "hidden", {"visible": False}, notify=notify)

            else:
                self.emit_action(action, False, f"Unknown command: {action}", notify=False)
        except WebSocketError as e:
            self.disconnect("")
            self.emit_action(action, False, clean_str(str(e), 120), notify=notify)
        except Exception as e:
            self.emit_action(action, False, clean_str(str(e), 120), notify=notify)

    def try_connect(self, force=False):
        now = time.monotonic()
        if not force and (now - self.last_reconnect_try) < 5.0:
            return False
        self.last_reconnect_try = now
        try:
            ok = self.connect_and_identify()
            self.emit_state()
            return ok
        except Exception:
            self.disconnect("")
            return False

    def run_watch(self):
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        signal.signal(signal.SIGINT, lambda *_: sys.exit(0))

        self.try_connect(force=True)
        stdin_fd = sys.stdin.fileno()
        os.set_blocking(stdin_fd, False)
        stdin_buf = b""

        while True:
            now = time.monotonic()

            if not self.ws.connected():
                if (now - self.last_reconnect_try) >= 5.0:
                    self.try_connect(force=False)
            else:
                if self.auto_hide_at is not None and now >= self.auto_hide_at:
                    target_scene = self.auto_hide_scene
                    target_id = self.auto_hide_item_id
                    self.auto_hide_at = None
                    try:
                        if target_scene and target_id is not None:
                            self.request(
                                "SetSceneItemEnabled",
                                {
                                    "sceneName": target_scene,
                                    "sceneItemId": target_id,
                                    "sceneItemEnabled": False,
                                },
                            )
                        if target_scene == self.state["currentScene"]:
                            self.state["lowerThirdVisible"] = False
                            self.emit_state()
                    except Exception:
                        pass

                active_tick = self.state["streaming"] or self.state["recording"] or self.panel_open
                if active_tick and (now - self.last_status_poll) >= 1.0:
                    try:
                        self.sync_output_status()
                        self.last_status_poll = now
                        self.emit_state()
                    except Exception:
                        self.disconnect("")

            rlist = [stdin_fd]
            if self.ws.connected():
                rlist.append(self.ws.fileno())

            timeout = (
                0.5
                if (
                    self.ws.connected()
                    and (self.state["streaming"] or self.state["recording"] or self.panel_open or self.auto_hide_at)
                )
                else 1.5
            )
            try:
                ready, _, _ = select.select(rlist, [], [], timeout)
            except (ValueError, OSError):
                if not self.ws.connected():
                    time.sleep(0.2)
                    continue
                self.disconnect("")
                continue

            if self.ws.connected() and self.ws.fileno() in ready:
                try:
                    self.ws.sock.settimeout(0.5)
                    self.ws.recv_more()
                    for m in self.ws.pop_messages():
                        op = m.get("op")
                        if op == 5:
                            self.event_queue.append(m)
                        elif op == 7:
                            rd = m.get("d") or {}
                            self.pending[rd.get("requestId")] = rd
                    self.drain_events()
                except Exception:
                    self.disconnect("")

            if stdin_fd in ready:
                try:
                    chunk = os.read(stdin_fd, 8192)
                except BlockingIOError:
                    chunk = b""
                if chunk == b"":
                    break
                stdin_buf += chunk
                while b"\n" in stdin_buf:
                    line, stdin_buf = stdin_buf.split(b"\n", 1)
                    text = line.decode("utf-8", errors="replace").strip()
                    if not text:
                        continue
                    try:
                        cmd_obj = json.loads(text)
                    except ValueError:
                        continue
                    if isinstance(cmd_obj, dict):
                        self.handle_command(cmd_obj)
                        self.drain_events()


def main():
    parser = argparse.ArgumentParser(description="OBS WebSocket v5 bridge for Omarchy")
    parser.add_argument("--watch", action="store_true", help="Run persistent NDJSON watch daemon")
    parser.add_argument("--status", action="store_true", help="Print one-shot JSON state snapshot")
    parser.add_argument("--mic-input", default="", help="OBS microphone input name (auto-detected if empty)")
    parser.add_argument("--desktop-input", default="", help="OBS desktop audio input name (auto-detected if empty)")
    parser.add_argument("--lower-third-source", default="Lower Third", help="OBS lower-third source name")
    args = parser.parse_args()

    bridge = OBSBridge(
        mic_input=args.mic_input,
        desktop_input=args.desktop_input,
        lower_third_source=args.lower_third_source,
    )
    if args.status:
        try:
            bridge.connect_and_identify()
        except Exception as e:
            bridge.state["error"] = clean_str(str(e), 120)
        finally:
            bridge.ws.close()
        print(json.dumps(bridge.state, indent=2))
        return
    bridge.run_watch()


if __name__ == "__main__":
    main()
