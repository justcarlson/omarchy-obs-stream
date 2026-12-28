.pragma library

// Shared OBS & Stream Mode state + single-leader bridge coordinator across all
// mounted bar instances (multi-monitor safe: only one bridge process runs).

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
  error: "",
  // Stream Mode / Privacy fields (optional & default-safe for older bridges).
  // streamModeSupported flips true only when the active bridge emits them.
  streamModeSupported: false,
  streamModeActive: false,
  streamModeMode: "off",
  streamModeAutoActivate: true,
  panicActive: false,
  panicScene: "Be Right Back",
  cloakedRuleCount: 0,
  cloakedWindowCount: 0,
  focusedWindowCloaked: false,
  dndActive: false,
  stayAwakeActive: false,
  barCloaked: false
}

function sliceCodePoints(s, maxLen) {
  var out = ""
  var count = 0
  for (var i = 0; i < s.length && count < maxLen; i++) {
    var code = s.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      var next = s.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out += s.charAt(i) + s.charAt(i + 1)
        i++
        count++
        continue
      }
    }
    if (code >= 0xD800 && code <= 0xDFFF) continue
    out += s.charAt(i)
    count++
  }
  return out
}

// Neutralize markup characters before passing untrusted dynamic text into
// shared Omarchy tooltip/notification/UI sinks that might interpret rich text.
function sanitizePlainText(value, limit) {
  var maxLen = limit || 160
  var s = String(value === undefined || value === null ? "" : value)
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ")
  s = s.replace(/[<>]/g, "")
  s = s.replace(/\s+/g, " ").trim()
  return sliceCodePoints(s, maxLen)
}

function sanitizeStreamMode(value) {
  var s = String(value === undefined || value === null ? "" : value).toLowerCase().trim()
  if (s === "off" || s === "auto" || s === "manual") return s
  return "auto"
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

    // Optional Stream Mode / Privacy fields (enabled only when emitted by bridge)
    var hasStreamMode = st.streamModeActive !== undefined || st.streamModeMode !== undefined
    state.streamModeSupported = hasStreamMode
    state.streamModeActive = hasStreamMode && Boolean(st.streamModeActive)
    state.streamModeMode = hasStreamMode ? sanitizeStreamMode(st.streamModeMode) : "off"
    state.streamModeAutoActivate = hasStreamMode && (st.streamModeAutoActivate === undefined ? true : Boolean(st.streamModeAutoActivate))
    state.panicActive = hasStreamMode && Boolean(st.panicActive)
    state.panicScene = sanitizePlainText(st.panicScene || "Be Right Back", 120) || "Be Right Back"
    state.cloakedRuleCount = hasStreamMode ? Math.max(0, Math.floor(Number(st.cloakedRuleCount) || 0)) : 0
    state.cloakedWindowCount = hasStreamMode ? Math.max(0, Math.floor(Number(st.cloakedWindowCount) || 0)) : 0
    state.focusedWindowCloaked = hasStreamMode && Boolean(st.focusedWindowCloaked)
    state.dndActive = hasStreamMode && Boolean(st.dndActive)
    state.stayAwakeActive = hasStreamMode && Boolean(st.stayAwakeActive)
    state.barCloaked = hasStreamMode && Boolean(st.barCloaked)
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
