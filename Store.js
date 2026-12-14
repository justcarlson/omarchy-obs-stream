.pragma library

// Shared OBS state & single-leader bridge coordinator across all mounted
// bar instances (multi-monitor safe: only one obs-bridge.py process runs).

var listeners = []
var leader = null
var hasReceivedState = false

var state = {
  connected: false,
  streaming: false,
  streamReconnecting: false,
  streamTimecode: "00:00",
  streamSkippedFrames: 0,
  streamCongestion: 0.0,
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
  error: ""
}

// Neutralize markup characters before passing untrusted dynamic text into
// shared Omarchy tooltip/notification/UI sinks that might interpret rich text.
function sanitizePlainText(value, limit) {
  var maxLen = limit || 160
  var s = String(value === undefined || value === null ? "" : value)
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ")
  s = s.replace(/[<>]/g, "")
  s = s.replace(/\s+/g, " ").trim()
  return s.slice(0, maxLen)
}

function isLeader(panel) {
  return leader === panel
}

function register(panel) {
  if (listeners.indexOf(panel) < 0) listeners.push(panel)
  if (!leader) {
    leader = panel
    leader.startBridge()
  }
  if (hasReceivedState) {
    panel.syncFromStore(state)
  }
}

function unregister(panel) {
  listeners = listeners.filter(function(p) { return p !== panel })
  if (leader === panel) {
    leader.stopBridge()
    leader = listeners.length > 0 ? listeners[0] : null
    if (leader) leader.startBridge()
  }
}

function broadcast() {
  for (var i = 0; i < listeners.length; i++) {
    listeners[i].syncFromStore(state)
  }
}

function broadcastAction(msg) {
  for (var i = 0; i < listeners.length; i++) {
    listeners[i].onBridgeAction(msg)
  }
}

function handleLine(raw) {
  var trimmed = String(raw || "").trim()
  if (!trimmed) return
  var msg
  try {
    msg = JSON.parse(trimmed)
  } catch (e) {
    return
  }
  if (!msg || typeof msg !== "object") return

  if (msg.type === "state" && msg.state && typeof msg.state === "object") {
    var st = msg.state
    hasReceivedState = true
    state.connected = Boolean(st.connected)
    state.streaming = Boolean(st.streaming)
    state.streamReconnecting = Boolean(st.streamReconnecting)
    state.streamTimecode = sanitizePlainText(st.streamTimecode || "00:00", 24)
    state.streamSkippedFrames = Number(st.streamSkippedFrames) || 0
    state.streamCongestion = Number(st.streamCongestion) || 0.0
    state.recording = Boolean(st.recording)
    state.recordPaused = Boolean(st.recordPaused)
    state.recordTimecode = sanitizePlainText(st.recordTimecode || "00:00", 24)
    state.currentScene = sanitizePlainText(st.currentScene || "", 120)
    var rawScenes = Array.isArray(st.scenes) ? st.scenes : []
    var cleanScenes = []
    for (var i = 0; i < rawScenes.length && i < 64; i++) {
      var name = sanitizePlainText(rawScenes[i], 120)
      if (name !== "") cleanScenes.push(name)
    }
    state.scenes = cleanScenes
    state.micMuted = Boolean(st.micMuted)
    state.micAvailable = Boolean(st.micAvailable)
    state.desktopMuted = Boolean(st.desktopMuted)
    state.desktopAvailable = Boolean(st.desktopAvailable)
    state.lowerThirdAvailable = Boolean(st.lowerThirdAvailable)
    state.lowerThirdVisible = Boolean(st.lowerThirdVisible)
    state.lowerThirdName = sanitizePlainText(st.lowerThirdName || "", 80)
    state.lowerThirdRole = sanitizePlainText(st.lowerThirdRole || "", 100)
    state.lowerThirdHold = Number(st.lowerThirdHold) || 8
    state.chapterCount = Number(st.chapterCount) || 0
    state.lastChapter = sanitizePlainText(st.lastChapter || "", 100)
    state.error = sanitizePlainText(st.error || "", 120)
    broadcast()
  } else if (msg.type === "action") {
    broadcastAction(msg)
  }
}

function sendCommand(cmdObj) {
  if (!leader) return false
  return leader.sendBridgeCommand(cmdObj)
}

function notifyPanelOpen() {
  var anyOpen = false
  for (var i = 0; i < listeners.length; i++) {
    if (listeners[i].opened) {
      anyOpen = true
      break
    }
  }
  sendCommand({ cmd: "set_panel_open", open: anyOpen })
}

function targetForMonitor(monName, fallback) {
  if (monName) {
    for (var i = 0; i < listeners.length; i++) {
      var p = listeners[i]
      if (p && typeof p.monitorName === "function" && p.monitorName() === monName) {
        return p
      }
    }
  }
  return fallback || (listeners.length > 0 ? listeners[0] : null)
}

function anyOpened() {
  for (var i = 0; i < listeners.length; i++) {
    if (listeners[i] && listeners[i].opened) return listeners[i]
  }
  return null
}

function closeAll() {
  for (var i = 0; i < listeners.length; i++) {
    if (listeners[i] && listeners[i].opened) listeners[i].close()
  }
}
