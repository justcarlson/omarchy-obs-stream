import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Hyprland
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Store.js" as Store

// OBS Studio bar status pill + keyboard-driven streaming & privacy control panel.
// IPC target `io.github.justcarlson.obs-stream` supports instant hotkey commands:
//   toggle, open, close, toggleMic, muteMic, unmuteMic, toggleDesktopAudio,
//   switchScene <name>, nextScene, prevScene, toggleRecord, toggleRecordPause,
//   toggleStream, addChapter [name], triggerLowerThird, hideLowerThird,
//   toggleStreamMode, enableStreamMode, disableStreamMode, togglePanic,
//   toggleWindowCloak, refresh.
Panel {
  id: root
  moduleName: "io.github.justcarlson.obs-stream"
  ipcTarget: "io.github.justcarlson.obs-stream"
  manageIpc: false

  readonly property Item body: panel.loadedContent
  readonly property color foreground: bar ? bar.foreground : Commons.Color.foreground
  readonly property color urgent: bar ? bar.urgent : Commons.Color.urgent
  readonly property color accent: Commons.Color.accent
  readonly property string fontFamily: bar ? bar.fontFamily : Style.font.family

  readonly property string pluginDir: {
    var u = String(Qt.resolvedUrl("."))
    if (u.indexOf("file://") === 0) u = u.slice(7)
    if (u.endsWith("/")) u = u.slice(0, -1)
    return decodeURIComponent(u)
  }

  // Optional shell.json widget settings.
  readonly property string micInputSetting: Store.sanitizePlainText(root.setting("micInput", ""), 120)
  readonly property string desktopInputSetting: Store.sanitizePlainText(root.setting("desktopInput", ""), 120)
  readonly property string lowerThirdSourceSetting: Store.sanitizePlainText(root.setting("lowerThirdSource", "Lower Third"), 120)
  readonly property string panicSceneSetting: Store.sanitizePlainText(root.setting("panicScene", ""), 120)

  // Can be turned off via `omarchy agent look plugin --set bridgeEnabled=false ...`
  // to inspect deterministic bar states without touching live OBS.
  property bool bridgeEnabled: true

  // Mirrored OBS state properties (also directly settable in preview mode).
  property bool connected: false
  property bool streaming: false
  property bool streamReconnecting: false
  property string streamTimecode: "00:00"
  property int streamSkippedFrames: 0
  property real streamCongestion: 0.0
  property bool recording: false
  property bool recordPaused: false
  property string recordTimecode: "00:00"
  property string currentScene: ""
  property var scenes: []
  property bool micMuted: false
  property bool micAvailable: false
  property bool desktopMuted: false
  property bool desktopAvailable: false
  property bool lowerThirdAvailable: false
  property bool lowerThirdVisible: false
  property string lowerThirdName: ""
  property string lowerThirdRole: ""
  property real lowerThirdHold: 8
  property int chapterCount: 0
  property string lastChapter: ""
  property string bridgeError: ""
  property string statusNotice: ""
  property bool statusNoticeIsError: false

  // Mirrored Stream Mode / Privacy state properties.
  property bool streamModeSupported: false
  property bool streamModeActive: false
  property string streamModeMode: "off"
  property bool streamModeAutoActivate: true
  property bool panicActive: false
  property string panicScene: "Be Right Back"
  property int cloakedRuleCount: 0
  property int cloakedWindowCount: 0
  property bool focusedWindowCloaked: false
  property bool dndActive: false
  property bool stayAwakeActive: false
  property bool barCloaked: false

  readonly property bool isActiveOutput: connected && (streaming || recording)
  readonly property bool showUrgent: panicActive || (connected && (streaming || recording || micMuted))
  readonly property bool isVerticalBar: bar ? Boolean(bar.vertical) : false

  readonly property string barGlyph: {
    if (panicActive) return "\u{F0ECC}"             // md-shield_alert
    if (!connected) {
      return streamModeActive ? "\u{F0565}" : "\u{F1721}"  // md-shield_check / md-broadcast_off
    }
    if (micMuted) return "\u{F036D}"                 // md-microphone_off
    if (streaming) return "\u{F1720}"                // md-broadcast
    if (recording) return "\u{F0EC2}"                // md-record_circle
    if (streamModeActive) return "\u{F0565}"         // md-shield_check
    return "\u{F1720}"                               // md-broadcast
  }

  readonly property string barLabel: {
    if (isVerticalBar) return ""
    if (panicActive) return strings.t("bar.brb")
    if (connected) {
      if (streaming) {
        if (streamReconnecting) return strings.t("bar.reconnecting")
        if (micMuted) return strings.t("bar.liveMuted").arg(streamTimecode)
        if (recording) return strings.t("bar.liveRec").arg(streamTimecode)
        return strings.t("bar.live").arg(streamTimecode)
      }
      if (recording) {
        if (micMuted) return strings.t("bar.recMuted").arg(recordTimecode)
        if (recordPaused) return strings.t("bar.recPaused").arg(recordTimecode)
        return strings.t("bar.rec").arg(recordTimecode)
      }
      if (micMuted) return strings.t("bar.micMuted")
    }
    if (streamModeActive) return strings.t("bar.safe")
    return ""
  }

  readonly property string privacySummary: {
    if (panicActive) return strings.t("tooltip.privacyBrb")
    if (streamModeActive) {
      if (cloakedWindowCount > 0) {
        return strings.t("tooltip.privacyActive").arg(Commons.I18n.formatNumber(cloakedWindowCount))
      }
      return strings.t("tooltip.privacyActiveBasic")
    }
    if (streamModeMode === "auto") return strings.t("tooltip.privacyAuto")
    return strings.t("tooltip.privacyOff")
  }

  readonly property string barTooltip: {
    if (!connected) {
      return streamModeSupported
        ? strings.t("tooltip.offlinePrivacy").arg(privacySummary)
        : strings.t("tooltip.offline")
    }
    var sceneText = Store.sanitizePlainText(currentScene || strings.t("status.noScene"), 80)
    var micText = micMuted ? strings.t("audio.muted") : strings.t("audio.live")
    if (streaming || recording) {
      var parts = []
      if (streaming) parts.push(streamReconnecting ? strings.t("status.reconnecting") : strings.t("status.live").arg(streamTimecode))
      if (recording) parts.push(recordPaused ? strings.t("status.paused").arg(recordTimecode) : strings.t("status.rec").arg(recordTimecode))
      return streamModeSupported
        ? strings.t("tooltip.activePrivacy").arg(parts.join(" · ")).arg(sceneText).arg(micText).arg(privacySummary)
        : strings.t("tooltip.active").arg(parts.join(" · ")).arg(sceneText).arg(micText)
    }
    return streamModeSupported
      ? strings.t("tooltip.readyPrivacy").arg(sceneText).arg(micText).arg(privacySummary)
      : strings.t("tooltip.ready").arg(sceneText).arg(micText)
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  Component.onCompleted: {
    if (bridgeEnabled) Store.register(root)
  }

  Component.onDestruction: {
    Store.unregister(root)
  }

  onOpenedChanged: {
    if (opened) {
      if (body && typeof body.reset === "function") body.reset()
      Qt.callLater(function() { if (panel.loadedContent) panel.loadedContent.forceActiveFocus() })
    }
    if (bridgeEnabled) Store.notifyPanelOpen()
  }

  // Re-apply live Hyprland no_screen_share rules after any `hyprctl reload`.
  Connections {
    target: Hyprland
    function onRawEvent(event) {
      if (root.bridgeEnabled && root.streamModeSupported && Store.isLeader(root) && event && event.name === "configreloaded") {
        Store.sendCommand({ cmd: "hypr_reloaded" })
      }
    }
  }

  function startBridge() {
    if (!bridgeEnabled) return
    if (!bridgeProc.running) {
      // Run bin/obs-stream-bridge (which delegates to bin/obs-bridge.mjs when
      // node_modules and obs-stream-engine are absent), or fall back directly
      // to the self-contained OBS-only Node ESM bundle.
      var argv = [
        "sh", "-c",
        'bin="$1"; mjs="$2"; panic="$3"; shift 3; if [ -x "$bin" ]; then if [ -n "$panic" ]; then exec "$bin" "$@" --panic-scene "$panic"; else exec "$bin" "$@"; fi; else exec "$mjs" "$@"; fi',
        "_",
        pluginDir + "/bin/obs-stream-bridge",
        pluginDir + "/bin/obs-bridge.mjs",
        panicSceneSetting,
        "--watch"
      ]
      if (micInputSetting !== "") argv.push("--mic-input", micInputSetting)
      if (desktopInputSetting !== "") argv.push("--desktop-input", desktopInputSetting)
      if (lowerThirdSourceSetting !== "") argv.push("--lower-third-source", lowerThirdSourceSetting)
      bridgeProc.command = argv
      bridgeProc.running = true
    }
  }

  function stopBridge() {
    restartTimer.stop()
    if (bridgeProc.running) bridgeProc.running = false
  }

  function sendBridgeCommand(cmdObj) {
    if (!bridgeEnabled) return false
    if (!bridgeProc.running) startBridge()
    if (!bridgeProc.running) return false
    bridgeProc.write(JSON.stringify(cmdObj) + "\n")
    return true
  }

  function syncFromStore(st) {
    root.connected = st.connected
    root.streaming = st.streaming
    root.streamReconnecting = st.streamReconnecting
    root.streamTimecode = st.streamTimecode
    root.streamSkippedFrames = st.streamSkippedFrames
    root.streamCongestion = st.streamCongestion
    root.recording = st.recording
    root.recordPaused = st.recordPaused
    root.recordTimecode = st.recordTimecode
    root.currentScene = st.currentScene
    root.scenes = st.scenes
    root.micMuted = st.micMuted
    root.micAvailable = st.micAvailable
    root.desktopMuted = st.desktopMuted
    root.desktopAvailable = st.desktopAvailable
    root.lowerThirdAvailable = st.lowerThirdAvailable
    root.lowerThirdVisible = st.lowerThirdVisible
    root.lowerThirdName = st.lowerThirdName
    root.lowerThirdRole = st.lowerThirdRole
    root.lowerThirdHold = st.lowerThirdHold
    root.chapterCount = st.chapterCount
    root.lastChapter = st.lastChapter
    root.bridgeError = st.error
    root.streamModeSupported = st.streamModeSupported
    root.streamModeActive = st.streamModeActive
    root.streamModeMode = st.streamModeMode
    root.streamModeAutoActivate = st.streamModeAutoActivate
    root.panicActive = st.panicActive
    root.panicScene = st.panicScene
    root.cloakedRuleCount = st.cloakedRuleCount
    root.cloakedWindowCount = st.cloakedWindowCount
    root.focusedWindowCloaked = st.focusedWindowCloaked
    root.dndActive = st.dndActive
    root.stayAwakeActive = st.stayAwakeActive
    root.barCloaked = st.barCloaked
  }

  function showNotice(text, isError) {
    root.statusNotice = Store.sanitizePlainText(text, 140)
    root.statusNoticeIsError = Boolean(isError)
    noticeClearTimer.restart()
  }

  function sendDesktopNotification(bodyText) {
    if (!Store.isLeader(root)) return
    var safeTitle = Store.sanitizePlainText(strings.t("notify.title"), 60)
    var safeBody = Store.sanitizePlainText(bodyText, 140)
    if (!safeBody) return
    notifyProc.command = ["omarchy-notification-send", safeTitle, safeBody]
    notifyProc.running = true
  }

  function onBridgeAction(msg) {
    var action = String(msg.action || "")
    var ok = Boolean(msg.ok)
    var rawMsg = Store.sanitizePlainText(msg.message || "", 140)
    // Suppress desktop notification toasts while Stream Mode is active so hotkey
    // confirmations never pop up over a live broadcast.
    var wantNotify = Boolean(msg.notify) && !root.opened && !root.streamModeActive

    if (!ok) {
      var errText = rawMsg || strings.t("error.offline")
      showNotice(errText, true)
      if (wantNotify) sendDesktopNotification(errText)
      return
    }

    var text = ""
    if (action === "toggle_mic" || action === "set_mic_mute") {
      text = (msg.data && msg.data.micMuted) ? strings.t("notify.micMuted") : strings.t("notify.micLive")
    } else if (action === "toggle_desktop_mute") {
      text = (msg.data && msg.data.desktopMuted) ? strings.t("notify.desktopMuted") : strings.t("notify.desktopLive")
    } else if (action === "switch_scene" || action === "cycle_scene") {
      text = strings.t("notify.scene").arg(rawMsg)
    } else if (action === "create_chapter") {
      text = rawMsg ? strings.t("notify.chapter").arg(rawMsg) : strings.t("notify.chapterUnnamed")
    } else if (action === "trigger_lower_third") {
      text = strings.t("notify.lowerThird")
    } else if (action === "hide_lower_third") {
      text = strings.t("notify.lowerThirdHidden")
    } else if (action === "toggle_record") {
      text = (msg.data && msg.data.recording) ? strings.t("notify.recordStarted") : strings.t("notify.recordStopped")
    } else if (action === "toggle_stream") {
      text = (msg.data && msg.data.streaming) ? strings.t("notify.streamStarted") : strings.t("notify.streamStopped")
    } else if (action === "toggle_stream_mode" || action === "set_stream_mode") {
      if (msg.data && msg.data.streamModeActive) {
        text = strings.t("notify.streamModeOn")
      } else if (msg.data && msg.data.streamModeMode === "auto") {
        text = strings.t("notify.streamModeAuto")
      } else if (msg.data && msg.data.streamModeActive === false) {
        text = strings.t("notify.streamModeOff")
      } else {
        text = rawMsg || (root.streamModeActive ? strings.t("notify.streamModeOn") : strings.t("notify.streamModeOff"))
      }
    } else if (action === "toggle_panic") {
      var engaged = (msg.data && msg.data.panicActive !== undefined) ? Boolean(msg.data.panicActive) : root.panicActive
      text = engaged ? strings.t("notify.panicOn") : strings.t("notify.panicOff")
    } else if (action === "toggle_window_cloak") {
      var cloaked = (msg.data && msg.data.focusedWindowCloaked !== undefined) ? Boolean(msg.data.focusedWindowCloaked) : root.focusedWindowCloaked
      text = cloaked ? strings.t("notify.windowCloaked") : strings.t("notify.windowUncloaked")
    }

    if (text !== "") {
      showNotice(text, false)
      if (wantNotify) sendDesktopNotification(text)
    }
  }

  function cmdToggleMic(notify) { Store.sendCommand({ cmd: "toggle_mic", notify: Boolean(notify) }) }
  function cmdSetMicMute(muted, notify) { Store.sendCommand({ cmd: "set_mic_mute", muted: Boolean(muted), notify: Boolean(notify) }) }
  function cmdToggleDesktopAudio(notify) { Store.sendCommand({ cmd: "toggle_desktop_mute", notify: Boolean(notify) }) }
  function cmdSwitchScene(sceneName, notify) { Store.sendCommand({ cmd: "switch_scene", sceneName: String(sceneName || ""), notify: Boolean(notify) }) }
  function cmdCycleScene(direction, notify) { Store.sendCommand({ cmd: "cycle_scene", direction: direction, notify: Boolean(notify) }) }
  function cmdToggleStream(notify) { Store.sendCommand({ cmd: "toggle_stream", notify: Boolean(notify) }) }
  function cmdToggleRecord(notify) { Store.sendCommand({ cmd: "toggle_record", notify: Boolean(notify) }) }
  function cmdToggleRecordPause(notify) { Store.sendCommand({ cmd: "toggle_record_pause", notify: Boolean(notify) }) }
  function cmdAddChapter(chapterName, notify) { Store.sendCommand({ cmd: "create_chapter", chapterName: String(chapterName || ""), notify: Boolean(notify) }) }
  function cmdTriggerLowerThird(opts, notify) {
    var payload = { cmd: "trigger_lower_third", notify: Boolean(notify) }
    if (opts && opts.name !== undefined) payload.name = String(opts.name)
    if (opts && opts.role !== undefined) payload.role = String(opts.role)
    if (opts && opts.hold !== undefined) payload.hold = Number(opts.hold)
    Store.sendCommand(payload)
  }
  function cmdHideLowerThird(notify) { Store.sendCommand({ cmd: "hide_lower_third", notify: Boolean(notify) }) }
  function cmdToggleStreamMode(notify) {
    if (!root.streamModeSupported) {
      var msg = strings.t("error.streamModeUnavailable")
      showNotice(msg, true)
      if (notify) sendDesktopNotification(msg)
      return
    }
    Store.sendCommand({ cmd: "toggle_stream_mode", notify: Boolean(notify) })
  }
  function cmdSetStreamMode(mode, notify) {
    if (!root.streamModeSupported) {
      var msg = strings.t("error.streamModeUnavailable")
      showNotice(msg, true)
      if (notify) sendDesktopNotification(msg)
      return
    }
    Store.sendCommand({ cmd: "set_stream_mode", mode: Store.sanitizeStreamMode(mode), notify: Boolean(notify) })
  }
  function cmdTogglePanic(notify) {
    if (!root.streamModeSupported) {
      var msg = strings.t("error.streamModeUnavailable")
      showNotice(msg, true)
      if (notify) sendDesktopNotification(msg)
      return
    }
    Store.sendCommand({ cmd: "toggle_panic", notify: Boolean(notify) })
  }
  function cmdToggleWindowCloak(notify) {
    if (!root.streamModeSupported) {
      var msg = strings.t("error.streamModeUnavailable")
      showNotice(msg, true)
      if (notify) sendDesktopNotification(msg)
      return
    }
    Store.sendCommand({ cmd: "toggle_window_cloak", notify: Boolean(notify) })
  }
  function cmdRefresh() { Store.sendCommand({ cmd: "refresh", notify: false }) }

  function monitorName() {
    var win = button && button.QsWindow ? button.QsWindow.window : null
    return win && win.screen ? String(win.screen.name || "") : ""
  }

  function focusedPanel() {
    var mon = Hyprland.focusedMonitor ? String(Hyprland.focusedMonitor.name || "") : ""
    return Store.targetForMonitor(mon, root)
  }

  Process {
    id: bridgeProc
    stdinEnabled: true
    stdout: SplitParser {
      onRead: function(line) { Store.handleLine(line) }
    }
    onExited: function(code, status) {
      if (root.bridgeEnabled && Store.isLeader(root)) {
        restartTimer.restart()
      }
    }
  }

  Process {
    id: notifyProc
  }

  Timer {
    id: restartTimer
    interval: 3000
    repeat: false
    onTriggered: {
      if (root.bridgeEnabled && Store.isLeader(root)) root.startBridge()
    }
  }

  Timer {
    id: noticeClearTimer
    interval: 4000
    repeat: false
    onTriggered: {
      root.statusNotice = ""
      root.statusNoticeIsError = false
    }
  }

  ShellIpc {
    target: root.ipcTarget
    function open(): void { var t = root.focusedPanel(); if (t) t.open() }
    function close(): void { Store.closeAll() }
    function show(): void { var t = root.focusedPanel(); if (t) t.open() }
    function hide(): void { Store.closeAll() }
    function toggle(): void {
      var openOne = Store.anyOpened()
      if (openOne) {
        Store.closeAll()
      } else {
        var t = root.focusedPanel()
        if (t) t.open()
      }
    }

    function toggleMic(): void { root.cmdToggleMic(true) }
    function muteMic(): void { root.cmdSetMicMute(true, true) }
    function unmuteMic(): void { root.cmdSetMicMute(false, true) }
    function toggleDesktopAudio(): void { root.cmdToggleDesktopAudio(true) }
    function switchScene(sceneName: string): void { root.cmdSwitchScene(sceneName, true) }
    function nextScene(): void { root.cmdCycleScene(1, true) }
    function prevScene(): void { root.cmdCycleScene(-1, true) }
    function toggleRecord(): void { root.cmdToggleRecord(true) }
    function toggleRecordPause(): void { root.cmdToggleRecordPause(true) }
    function toggleStream(): void { root.cmdToggleStream(true) }
    function addChapter(chapterName: string): void { root.cmdAddChapter(chapterName || "", true) }
    function triggerLowerThird(): void { root.cmdTriggerLowerThird(null, true) }
    function hideLowerThird(): void { root.cmdHideLowerThird(true) }
    function toggleStreamMode(): void { root.cmdToggleStreamMode(true) }
    function enableStreamMode(): void { root.cmdSetStreamMode("manual", true) }
    function disableStreamMode(): void { root.cmdSetStreamMode("off", true) }
    function togglePanic(): void { root.cmdTogglePanic(true) }
    function toggleWindowCloak(): void { root.cmdToggleWindowCloak(true) }
    function refresh(): void { root.cmdRefresh() }
  }

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.barGlyph
    labelText: root.barLabel
    active: root.showUrgent || root.streamModeActive
    activeColor: root.showUrgent ? root.urgent : root.accent
    tooltipText: root.barTooltip
    opacity: root.connected || root.opened || root.streamModeActive || root.panicActive ? 1.0 : 0.55
    Behavior on opacity {
      NumberAnimation { duration: Style.duration(150); easing.type: Easing.OutCubic }
    }
    onPressed: function(buttonCode) {
      if (buttonCode === Qt.MiddleButton) {
        root.cmdToggleMic(true)
      } else if (buttonCode === Qt.RightButton) {
        if (root.recording) root.cmdAddChapter("", true)
        else root.toggle()
      } else {
        root.toggle()
      }
    }
  }

  KeyboardPanel {
    id: panel
    anchorItem: button
    owner: root
    bar: root.bar
    open: root.opened
    focusTarget: panel.loadedContent
    contentWidth: panel.fittedContentWidth(Style.space(400))
    contentHeight: panel.fittedContentHeight(panel.loadedContentHeight, Style.space(720))

    content: PanelBody {
      anchors.fill: parent
      host: root
      foreground: root.foreground
      urgent: root.urgent
      accent: root.accent
      fontFamily: root.fontFamily
      onDismiss: root.close()
      onTabRequested: function(direction) { root.switchPanel(direction) }
    }
  }
}
