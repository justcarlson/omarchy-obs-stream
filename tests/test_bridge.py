#!/usr/bin/env python3
"""Mock OBS WebSocket v5 regression suite for obs-bridge.py & Store.js sanitization."""

import base64
import hashlib
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

BRIDGE = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "bin", "obs-bridge.py"))
STORE_JS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "Store.js"))
SECRET_PW = "s3cr3t-obs-test-pw-999"


class MockOBSServer:
    def __init__(self, mic_name="Mic/Aux"):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.sock.listen(4)
        self.stop_ev = threading.Event()
        self.calls = []
        self.mic_name = mic_name
        self.mic_muted = False
        self.desktop_muted = False
        self.streaming = False
        self.recording = True
        self.record_paused = False
        self.current_scene = "Main"
        self.lower_third_enabled = False
        self.lower_third_url = "file:///tmp/lower-third.html?name=Alex&role=Host&hold=1"
        self.client_conn = None
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def start(self):
        self.thread.start()

    def close(self):
        self.stop_ev.set()
        try:
            self.sock.close()
        except Exception:
            pass

    def _send_frame(self, conn, obj):
        data = json.dumps(obj).encode("utf-8")
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126:
            hdr.append(n)
        elif n < 65536:
            hdr.append(126)
            hdr.extend(struct.pack("!H", n))
        else:
            hdr.append(127)
            hdr.extend(struct.pack("!Q", n))
        conn.sendall(bytes(hdr) + data)

    def _recv_frame(self, conn):
        hdr = conn.recv(2)
        if len(hdr) < 2:
            return None
        op = hdr[0] & 0x0F
        masked = (hdr[1] & 0x80) != 0
        length = hdr[1] & 0x7F
        if length == 126:
            length = struct.unpack("!H", conn.recv(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", conn.recv(8))[0]
        mask = conn.recv(4) if masked else b""
        buf = bytearray()
        while len(buf) < length:
            chunk = conn.recv(length - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        if masked:
            buf = bytearray(b ^ mask[i & 3] for i, b in enumerate(buf))
        if op == 8:
            return None
        return json.loads(buf.decode("utf-8"))

    def push_event(self, event_type, event_data):
        if self.client_conn:
            self._send_frame(self.client_conn, {"op": 5, "d": {"eventType": event_type, "eventData": event_data}})

    def _serve(self):
        self.sock.settimeout(0.5)
        while not self.stop_ev.is_set():
            try:
                conn, _ = self.sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self._handle_client(conn)

    def _handle_client(self, conn):
        self.client_conn = conn
        req = conn.recv(4096).decode("iso-8859-1")
        key = ""
        for line in req.splitlines():
            if line.lower().startswith("sec-websocket-key:"):
                key = line.split(":", 1)[1].strip()
        accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
        ).decode()
        conn.sendall(
            f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n".encode()
        )
        salt = "test-salt-123"
        challenge = "test-challenge-456"
        self._send_frame(
            conn,
            {"op": 0, "d": {"obsWebSocketVersion": "5.5.0", "rpcVersion": 1, "authentication": {"salt": salt, "challenge": challenge}}},
        )

        ident = self._recv_frame(conn)
        secret = base64.b64encode(hashlib.sha256((SECRET_PW + salt).encode()).digest()).decode()
        expected_auth = base64.b64encode(hashlib.sha256((secret + challenge).encode()).digest()).decode()
        assert ident["op"] == 1
        assert ident["d"]["authentication"] == expected_auth, "OBS WS v5 auth mismatch"
        self._send_frame(conn, {"op": 2, "d": {"negotiatedRpcVersion": 1}})

        while not self.stop_ev.is_set():
            try:
                msg = self._recv_frame(conn)
            except Exception:
                break
            if msg is None:
                break
            if msg.get("op") != 6:
                continue
            d = msg["d"]
            rtype = d["requestType"]
            rid = d["requestId"]
            rdata = d.get("requestData") or {}
            self.calls.append((rtype, rdata))
            resp = {}
            ok = True
            comment = ""

            if rtype == "GetInputList":
                resp = {
                    "inputs": [
                        {"inputName": self.mic_name, "unversionedInputKind": "pulse_input_capture"},
                        {"inputName": "Desktop Audio", "unversionedInputKind": "pulse_output_capture"},
                    ]
                }
            elif rtype == "GetSceneList":
                resp = {
                    "currentProgramSceneName": self.current_scene,
                    "scenes": [
                        {"sceneIndex": 0, "sceneName": "[Helper]"},
                        {"sceneIndex": 1, "sceneName": "Main"},
                        {"sceneIndex": 2, "sceneName": "Screen + Cam"},
                        {"sceneIndex": 3, "sceneName": "<img src=x>UntrustedScene"},
                    ],
                }
            elif rtype == "GetStreamStatus":
                resp = {"outputActive": self.streaming, "outputReconnecting": False, "outputTimecode": "00:02:15.100", "outputSkippedFrames": 0, "outputCongestion": 0.0}
            elif rtype == "GetRecordStatus":
                resp = {"outputActive": self.recording, "outputPaused": self.record_paused, "outputTimecode": "00:05:30.200"}
            elif rtype == "GetInputMute":
                name = rdata["inputName"]
                resp = {"inputMuted": self.mic_muted if name == self.mic_name else self.desktop_muted}
            elif rtype == "ToggleInputMute":
                name = rdata["inputName"]
                if name == self.mic_name:
                    self.mic_muted = not self.mic_muted
                    resp = {"inputMuted": self.mic_muted}
                else:
                    self.desktop_muted = not self.desktop_muted
                    resp = {"inputMuted": self.desktop_muted}
            elif rtype == "SetCurrentProgramScene":
                self.current_scene = rdata["sceneName"]
            elif rtype == "GetSceneItemList":
                resp = {"sceneItems": [{"sourceName": "Lower Third", "sceneItemId": 7, "sceneItemEnabled": self.lower_third_enabled}]}
            elif rtype == "GetInputSettings":
                resp = {"inputSettings": {"url": self.lower_third_url}}
            elif rtype == "SetInputSettings":
                self.lower_third_url = rdata["inputSettings"]["url"]
            elif rtype == "SetSceneItemEnabled":
                self.lower_third_enabled = bool(rdata["sceneItemEnabled"])
            elif rtype == "CreateRecordChapter":
                resp = {}
            elif rtype == "ToggleRecordPause":
                self.record_paused = not self.record_paused
                resp = {"outputPaused": self.record_paused}
            elif rtype == "ToggleStream":
                self.streaming = not self.streaming
                resp = {"outputActive": self.streaming}
            elif rtype == "ToggleRecord":
                self.recording = not self.recording
                resp = {"outputActive": self.recording}

            self._send_frame(
                conn,
                {
                    "op": 7,
                    "d": {
                        "requestType": rtype,
                        "requestId": rid,
                        "requestStatus": {"result": ok, "code": 100 if ok else 600, "comment": comment},
                        "responseData": resp,
                    },
                },
            )


def read_msg(proc, want_type, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        assert line, "bridge exited unexpectedly"
        assert SECRET_PW not in line, "PASSWORD LEAKED IN STDOUT!"
        obj = json.loads(line)
        if obj.get("type") == want_type:
            return obj
    raise AssertionError(f"Timed out waiting for {want_type}")


def test_bridge():
    srv = MockOBSServer(mic_name="Mic/Aux")
    srv.start()
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
        json.dump({"server_enabled": True, "server_port": srv.port, "server_password": SECRET_PW, "auth_required": True}, tf)
        cfg_path = tf.name

    env = os.environ.copy()
    env["OBS_WS_CONFIG"] = cfg_path
    proc = subprocess.Popen(
        [sys.executable, BRIDGE, "--watch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        env=env,
    )
    try:
        st = read_msg(proc, "state")["state"]
        assert st["connected"] is True
        assert st["currentScene"] == "Main"
        assert "[Helper]" not in st["scenes"], "nested helper scene should be hidden"
        assert st["scenes"][0] == "Main"
        assert st["micAvailable"] is True and st["micMuted"] is False
        assert st["recording"] is True
        assert st["recordTimecode"] == "05:30"
        assert st["lowerThirdAvailable"] is True
        assert st["lowerThirdName"] == "Alex"

        # 1. OBS-only mic mute toggle (auto-detected Mic/Aux)
        proc.stdin.write(json.dumps({"cmd": "toggle_mic", "notify": True}) + "\n")
        proc.stdin.flush()
        st = read_msg(proc, "state")["state"]
        act = read_msg(proc, "action")
        assert st["micMuted"] is True
        assert act["ok"] is True and act["data"]["micMuted"] is True
        assert ("ToggleInputMute", {"inputName": "Mic/Aux"}) in srv.calls

        # 2. Cycle scene
        proc.stdin.write(json.dumps({"cmd": "cycle_scene", "direction": 1}) + "\n")
        proc.stdin.flush()
        st = read_msg(proc, "state")["state"]
        act = read_msg(proc, "action")
        assert st["currentScene"] == "Screen + Cam"
        assert act["ok"] is True

        # 3. Chapter marker
        proc.stdin.write(json.dumps({"cmd": "create_chapter", "chapterName": "Live Demo"}) + "\n")
        proc.stdin.flush()
        st = read_msg(proc, "state")["state"]
        act = read_msg(proc, "action")
        assert st["chapterCount"] == 1 and st["lastChapter"] == "Live Demo"
        assert ("CreateRecordChapter", {"chapterName": "Live Demo"}) in srv.calls

        # 4. Lower third trigger with custom name/role + auto-hide
        proc.stdin.write(json.dumps({"cmd": "trigger_lower_third", "name": "Sam", "role": "Live Coding", "hold": 1}) + "\n")
        proc.stdin.flush()
        st = read_msg(proc, "state")["state"]
        act = read_msg(proc, "action")
        assert st["lowerThirdVisible"] is True
        assert "name=Sam" in srv.lower_third_url and "role=Live%20Coding" in srv.lower_third_url
        assert act["ok"] is True

        # 5. Live event push from OBS (InputMuteStateChanged)
        srv.push_event("InputMuteStateChanged", {"inputName": "Mic/Aux", "inputMuted": False})
        st = read_msg(proc, "state")["state"]
        assert st["micMuted"] is False

        # 6. Auto-hide after hold duration
        deadline = time.monotonic() + 3.5
        hidden = False
        while time.monotonic() < deadline:
            st = read_msg(proc, "state", timeout=3.5)["state"]
            if st["lowerThirdVisible"] is False:
                hidden = True
                break
        assert hidden, "Lower third did not auto-hide"

        # 7. Store.js markup-sanitization regression check
        store_src = open(STORE_JS).read()
        assert "replace(/[<>]/g" in store_src, "Store.js must strip markup brackets"
        print("ALL BRIDGE & SANITIZATION TESTS PASSED")
    finally:
        proc.terminate()
        _, err = proc.communicate(timeout=3)
        assert SECRET_PW not in err, "PASSWORD LEAKED IN STDERR!"
        srv.close()
        os.unlink(cfg_path)


if __name__ == "__main__":
    test_bridge()
