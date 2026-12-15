import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Store.js" as Store

// Quick-use streaming & privacy control sheet.
//
// Hierarchy (top -> bottom, tuned for live operator cognitive load):
//   1. Status Header     — 0.2s glance: LIVE/REC/BRB/SAFE pill + scene + refresh
//   2. Privacy & Panic   — instant BRB Panic (B), Cloak Window (W), Stream Mode (V)
//   3. Audio (OBS only)  — primary OBS Mic mute card (M) + aligned Desktop Audio (D)
//   4. Scenes            — 2-column flush grid with aligned keycaps (1-9, arrows)
//   5. Live Triggers     — Chapter markers (C) + Lower Third (L), shared right rail
//   6. Broadcast Output  — Start/Stop Stream (S), Record (R), Pause (P) safely at bottom
PanelKeyCatcher {
  id: body

  required property var host
  property color foreground: Commons.Color.foreground
  property color urgent: Commons.Color.urgent
  property color accent: Commons.Color.accent
  property string fontFamily: Style.font.family

  signal dismiss()

  readonly property color dim: Qt.darker(foreground, 1.4)
  readonly property color subtleBg: Qt.rgba(foreground.r, foreground.g, foreground.b, 0.04)

  // Shared alignment rails — every control row snaps to these exact metrics.
  readonly property int padX: Style.space(10)
  readonly property int iconColW: Style.space(20)
  readonly property int controlH: Style.space(34)
  readonly property int trailingColW: Style.space(98)
  readonly property int gridGap: Style.space(6)
  readonly property int statusColW: Style.space(44)

  property int sceneCursor: -1
  property bool stopStreamArmed: false
  property bool stopRecordArmed: false
  property bool editingLowerThird: false

  blocked: chapterInput.activeFocus || ltNameInput.activeFocus || ltRoleInput.activeFocus

  Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  function reset() {
    stopStreamArmed = false
    stopRecordArmed = false
    editingLowerThird = false
    chapterInput.text = ""
    syncSceneCursor()
    if (panelFlick) panelFlick.contentY = 0
    if (sceneFlick) sceneFlick.contentY = 0
  }

  function syncSceneCursor() {
    var list = host.scenes || []
    var idx = list.indexOf(host.currentScene)
    sceneCursor = idx >= 0 ? idx : (list.length > 0 ? 0 : -1)
  }

  function handleStreamButton() {
    if (!host.connected) return
    if (host.streaming) {
      if (stopStreamArmed) {
        stopStreamArmed = false
        armResetTimer.stop()
        host.cmdToggleStream(false)
      } else {
        stopStreamArmed = true
        stopRecordArmed = false
        armResetTimer.restart()
      }
    } else {
      host.cmdToggleStream(false)
    }
  }

  function handleRecordButton() {
    if (!host.connected) return
    if (host.recording) {
      if (stopRecordArmed) {
        stopRecordArmed = false
        armResetTimer.stop()
        host.cmdToggleRecord(false)
      } else {
        stopRecordArmed = true
        stopStreamArmed = false
        armResetTimer.restart()
      }
    } else {
      host.cmdToggleRecord(false)
    }
  }

  function submitChapter() {
    if (!host.connected || !host.recording) return
    var name = chapterInput.text.trim()
    host.cmdAddChapter(name, false)
    chapterInput.text = ""
    body.forceActiveFocus()
  }

  function toggleLowerThirdEditor() {
    if (!editingLowerThird) {
      ltNameInput.text = host.lowerThirdName || ""
      ltRoleInput.text = host.lowerThirdRole || ""
      editingLowerThird = true
      Qt.callLater(function() { ltNameInput.forceActiveFocus() })
    } else {
      editingLowerThird = false
      body.forceActiveFocus()
    }
  }

  function triggerLowerThirdWithEdits() {
    if (!host.connected || !host.lowerThirdAvailable) return
    host.cmdTriggerLowerThird({
      name: ltNameInput.text.trim(),
      role: ltRoleInput.text.trim()
    }, false)
    editingLowerThird = false
    body.forceActiveFocus()
  }

  function handleLowerThirdButton() {
    if (!host.connected || !host.lowerThirdAvailable) return
    if (host.lowerThirdVisible) {
      host.cmdHideLowerThird(false)
    } else {
      host.cmdTriggerLowerThird(null, false)
    }
  }

  function moveSceneCursor(dx, dy) {
    var list = host.scenes || []
    if (list.length === 0) return
    if (sceneCursor < 0) {
      sceneCursor = 0
      return
    }
    var delta = (dy !== 0 ? dy * 2 : 0) + (dx !== 0 ? dx : 0)
    var next = sceneCursor + delta
    if (next < 0) next = 0
    else if (next >= list.length) next = list.length - 1
    sceneCursor = next
  }

  function activateSceneCursor() {
    var list = host.scenes || []
    if (sceneCursor >= 0 && sceneCursor < list.length) {
      host.cmdSwitchScene(list[sceneCursor], false)
    }
  }

  // ---- Reusable aligned primitives -----------------------------------------

  // Section header with optional right-aligned shortcut hint or metadata.
  component SectionBar: RowLayout {
    id: secBar
    property string title: ""
    property string meta: ""
    width: parent ? parent.width : 0
    spacing: Style.space(8)

    PanelSectionHeader {
      text: secBar.title
      foreground: body.foreground
      fontFamily: body.fontFamily
      Layout.fillWidth: secBar.meta === ""
    }

    Item {
      visible: secBar.meta !== ""
      Layout.fillWidth: true
    }

    Text {
      visible: secBar.meta !== ""
      textFormat: Text.PlainText
      text: secBar.meta
      color: body.dim
      font.family: body.fontFamily
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
      Layout.maximumWidth: secBar.width * 0.58
      Layout.alignment: Qt.AlignVCenter
    }
  }

  // Compact status badge chip (used in header and Stream Mode active bar).
  component StatusChip: BorderSurface {
    id: chip
    property string text: ""
    property color toneColor: body.dim
    property bool filled: false
    property real fontSize: Style.font.caption
    property int padH: Style.space(6)
    property int padV: Style.space(2)

    implicitWidth: chipLabel.implicitWidth + padH * 2 + 2
    implicitHeight: chipLabel.implicitHeight + padV * 2 + 2
    radius: Style.cornerRadius
    color: filled
      ? Qt.rgba(toneColor.r, toneColor.g, toneColor.b, 0.16)
      : "transparent"
    borderSpec: Border.flat(
      Qt.rgba(toneColor.r, toneColor.g, toneColor.b, filled ? 0.65 : 0.34),
      1
    )

    Text {
      id: chipLabel
      anchors.centerIn: parent
      textFormat: Text.PlainText
      text: chip.text
      color: chip.toneColor
      font.family: body.fontFamily
      font.pixelSize: chip.fontSize
      font.bold: true
    }
  }

  // High-contrast action button for urgent/panic/output states where normal
  // Button's translucent active fill lacks contrast on dark themes.
  component ActionTile: BorderSurface {
    id: tile
    property string text: ""
    property string iconText: ""
    property string shortcutHint: ""
    property string tooltipText: ""
    property string tone: "normal" // "normal" | "accent" | "urgent" | "danger-solid"
    property bool enabled: true
    signal clicked()

    implicitHeight: body.controlH
    radius: Style.cornerRadius

    readonly property bool _hot: tileMouse.containsMouse && tile.enabled
    readonly property color _toneColor: tone === "urgent" || tone === "danger-solid" ? body.urgent
      : tone === "accent" ? body.accent
      : body.foreground

    color: !tile.enabled ? "transparent"
      : tileMouse.pressed ? Qt.rgba(_toneColor.r, _toneColor.g, _toneColor.b, tone === "danger-solid" ? 0.85 : 0.24)
      : tone === "danger-solid" ? body.urgent
      : _hot ? Qt.rgba(_toneColor.r, _toneColor.g, _toneColor.b, tone === "normal" ? 0.10 : 0.20)
      : tone === "urgent" ? Qt.rgba(body.urgent.r, body.urgent.g, body.urgent.b, 0.10)
      : tone === "accent" ? Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.12)
      : Style.normalFillFor(body.foreground, body.accent)

    borderSpec: tone === "danger-solid"
      ? Border.flat(body.urgent, 1)
      : tone === "normal"
      ? Border.controlSpec(_hot ? "hover-cursor" : "normal", body.foreground, body.accent)
      : Border.flat(Qt.rgba(_toneColor.r, _toneColor.g, _toneColor.b, _hot ? 0.9 : 0.65), 1)

    Behavior on color { ColorAnimation { duration: Style.duration(100) } }
    scale: tileMouse.pressed && tile.enabled ? 0.98 : 1.0
    Behavior on scale {
      NumberAnimation { duration: Style.duration(140); easing.type: Easing.Bezier; easing.bezierCurve: Style.easeOut }
    }

    readonly property color _fgColor: tone === "danger-solid" ? Commons.Color.background
      : tone === "urgent" ? body.urgent
      : tone === "accent" ? body.accent
      : body.foreground

    Row {
      anchors.centerIn: parent
      spacing: Style.space(6)

      Text {
        visible: tile.iconText !== ""
        textFormat: Text.PlainText
        text: tile.iconText
        color: tile._fgColor
        font.family: body.fontFamily
        font.pixelSize: Style.font.icon
        anchors.verticalCenter: parent.verticalCenter
      }

      Text {
        visible: tile.text !== ""
        textFormat: Text.PlainText
        text: tile.text
        color: tile.tone === "urgent" ? body.foreground : tile._fgColor
        font.family: body.fontFamily
        font.pixelSize: Style.font.body
        font.bold: tile.tone !== "normal"
        elide: Text.ElideRight
        maximumLineCount: 1
        anchors.verticalCenter: parent.verticalCenter
      }
    }

    // Subtle keycap badge pinned to trailing corner when space permits.
    Text {
      visible: tile.shortcutHint !== "" && tile.width >= Style.space(120)
      anchors.right: parent.right
      anchors.rightMargin: Style.space(7)
      anchors.verticalCenter: parent.verticalCenter
      textFormat: Text.PlainText
      text: tile.shortcutHint
      color: tile.tone === "danger-solid"
        ? Qt.rgba(Commons.Color.background.r, Commons.Color.background.g, Commons.Color.background.b, 0.75)
        : Qt.rgba(body.foreground.r, body.foreground.g, body.foreground.b, 0.42)
      font.family: body.fontFamily
      font.pixelSize: Style.font.caption
      font.bold: true
    }

    MouseArea {
      id: tileMouse
      anchors.fill: parent
      enabled: tile.enabled
      hoverEnabled: true
      cursorShape: tile.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
      onClicked: tile.clicked()
    }

    PanelToolTip {
      visible: tile.tooltipText !== "" && tileMouse.containsMouse
      text: tile.tooltipText
      fontFamily: body.fontFamily
    }
  }

  // Unified full-row toggle control. Locks icon, label, status word, and
  // ToggleSwitch to identical vertical rails across Stream Mode, OBS Mic,
  // and Desktop Audio so nothing ever stair-steps.
  component AlignedToggleRow: BorderSurface {
    id: tRow
    property string iconText: ""
    property color iconColor: body.foreground
    property string title: ""
    property string subtitle: ""
    property string stateText: ""
    property color stateColor: body.dim
    property bool stateBold: false
    property bool checked: false
    property bool enabled: true
    property bool prominent: false
    property string alertTone: "none" // "none" | "urgent" | "accent"
    property bool showSwitch: true
    default property alias extraSubtitle: extraSubSlot.data
    signal toggled()

    width: parent ? parent.width : 0
    implicitHeight: tRowLayout.implicitHeight + (prominent ? Style.space(14) : Style.space(10))
    radius: Style.cornerRadius
    opacity: enabled ? 1.0 : 0.45

    readonly property bool _hot: tRowMouse.containsMouse && tRow.enabled
    readonly property color _tintColor: alertTone === "urgent" ? body.urgent
      : alertTone === "accent" ? body.accent
      : body.foreground

    color: alertTone === "urgent"
      ? Qt.rgba(body.urgent.r, body.urgent.g, body.urgent.b, _hot ? 0.20 : 0.14)
      : alertTone === "accent"
      ? Qt.rgba(body.accent.r, body.accent.g, body.accent.b, _hot ? 0.14 : 0.08)
      : _hot
      ? Style.hoverFillFor(body.foreground, body.accent)
      : (prominent ? body.subtleBg : "transparent")

    borderSpec: alertTone === "urgent"
      ? Border.flat(body.urgent, 1)
      : alertTone === "accent"
      ? Border.flat(Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.55), 1)
      : prominent
      ? Border.controlSpec(_hot ? "hover-cursor" : "normal", body.foreground, body.accent)
      : (_hot ? Border.controlSpec("hover-cursor", body.foreground, body.accent) : Border.none())

    Behavior on color { ColorAnimation { duration: Style.duration(100) } }

    RowLayout {
      id: tRowLayout
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.verticalCenter: parent.verticalCenter
      anchors.leftMargin: body.padX
      anchors.rightMargin: body.padX
      spacing: Style.space(10)

      // Fixed-width centered icon column — guarantees identical label X.
      Item {
        Layout.preferredWidth: body.iconColW
        Layout.preferredHeight: body.iconColW
        Layout.alignment: Qt.AlignVCenter

        Text {
          anchors.centerIn: parent
          textFormat: Text.PlainText
          text: tRow.iconText
          color: tRow.iconColor
          font.family: body.fontFamily
          font.pixelSize: tRow.prominent ? Style.font.title : Style.font.icon
        }
      }

      Column {
        Layout.fillWidth: true
        Layout.alignment: Qt.AlignVCenter
        spacing: Style.space(2)

        Text {
          width: parent.width
          textFormat: Text.PlainText
          text: tRow.title
          color: body.foreground
          font.family: body.fontFamily
          font.pixelSize: Style.font.body
          font.bold: tRow.prominent
          elide: Text.ElideRight
        }

        Text {
          visible: tRow.subtitle !== ""
          width: parent.width
          textFormat: Text.PlainText
          text: tRow.subtitle
          color: body.dim
          font.family: body.fontFamily
          font.pixelSize: Style.font.caption
          elide: Text.ElideRight
        }

        Item {
          id: extraSubSlot
          width: parent.width
          visible: children.length > 0
          implicitHeight: children.length > 0 ? childrenRect.height : 0
        }
      }

      // Right-aligned fixed-width status word — lines up vertically across rows.
      Text {
        visible: tRow.stateText !== ""
        Layout.preferredWidth: body.statusColW
        Layout.alignment: Qt.AlignVCenter
        horizontalAlignment: Text.AlignRight
        textFormat: Text.PlainText
        text: tRow.stateText
        color: tRow.stateColor
        font.family: body.fontFamily
        font.pixelSize: Style.font.caption
        font.bold: tRow.stateBold
      }

      // Surrounding row owns clicks, so interactive: false removes the hidden
      // 6px cursorPad and locks every switch track flush to the right rail.
      ToggleSwitch {
        visible: tRow.showSwitch
        Layout.alignment: Qt.AlignVCenter
        checked: tRow.checked
        interactive: false
        trackHeight: Style.space(20)
        foreground: body.foreground
        accent: tRow.alertTone === "urgent" ? body.urgent : body.accent
      }
    }

    MouseArea {
      id: tRowMouse
      anchors.fill: parent
      enabled: tRow.enabled
      hoverEnabled: true
      cursorShape: tRow.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
      onClicked: tRow.toggled()
    }
  }

  Timer {
    id: armResetTimer
    interval: 4000
    repeat: false
    onTriggered: {
      body.stopStreamArmed = false
      body.stopRecordArmed = false
    }
  }

  Connections {
    target: body.host
    function onCurrentSceneChanged() { body.syncSceneCursor() }
    function onScenesChanged() { body.syncSceneCursor() }
    function onStreamingChanged() { if (!host.streaming) body.stopStreamArmed = false }
    function onRecordingChanged() { if (!host.recording) body.stopRecordArmed = false }
  }

  implicitWidth: Style.space(400)
  implicitHeight: mainCol.implicitHeight

  onCloseRequested: {
    if (editingLowerThird) {
      editingLowerThird = false
      body.forceActiveFocus()
    } else if (stopStreamArmed || stopRecordArmed) {
      stopStreamArmed = false
      stopRecordArmed = false
      armResetTimer.stop()
    } else {
      body.dismiss()
    }
  }

  onMoveRequested: function(dx, dy) {
    if (dx !== 0 || dy !== 0) body.moveSceneCursor(dx, dy)
  }

  onActivateRequested: function(modifiers) {
    body.activateSceneCursor()
  }

  onTextKey: function(text, modifiers) {
    if (modifiers & (Qt.ControlModifier | Qt.AltModifier)) return
    var k = String(text || "").toLowerCase()
    if (k >= "1" && k <= "9") {
      var idx = Number(k) - 1
      var list = host.scenes || []
      if (idx >= 0 && idx < list.length) host.cmdSwitchScene(list[idx], false)
    } else if (k === "b") {
      if (host.streamModeSupported) host.cmdTogglePanic(false)
    } else if (k === "v") {
      if (host.streamModeSupported) host.cmdToggleStreamMode(false)
    } else if (k === "w") {
      if (host.streamModeSupported) host.cmdToggleWindowCloak(false)
    } else if (k === "m") {
      host.cmdToggleMic(false)
    } else if (k === "d") {
      host.cmdToggleDesktopAudio(false)
    } else if (k === "l") {
      body.handleLowerThirdButton()
    } else if (k === "c") {
      if (host.recording) {
        if (modifiers & Qt.ShiftModifier) host.cmdAddChapter("", false)
        else chapterInput.forceActiveFocus()
      }
    } else if (k === "p") {
      if (host.recording) host.cmdToggleRecordPause(false)
    } else if (k === "r") {
      body.handleRecordButton()
    } else if (k === "s") {
      body.handleStreamButton()
    }
  }

  Flickable {
    id: panelFlick
    anchors.fill: parent
    contentWidth: width
    contentHeight: mainCol.implicitHeight
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    flickableDirection: Flickable.VerticalFlick
    interactive: contentHeight > height
    ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

    Column {
      id: mainCol
      width: panelFlick.width
      spacing: Style.space(10)

      // ==== 1. Status Header (vertically centered pill + refresh button) ====
      RowLayout {
        width: parent.width
        spacing: Style.space(10)

        Item {
          Layout.preferredWidth: Style.space(28)
          Layout.preferredHeight: Style.space(28)
          Layout.alignment: Qt.AlignVCenter

          Text {
            anchors.centerIn: parent
            textFormat: Text.PlainText
            text: host.barGlyph
            color: host.showUrgent ? body.urgent
              : host.streamModeActive ? body.accent
              : host.connected ? body.foreground
              : body.dim
            font.family: body.fontFamily
            font.pixelSize: Style.font.display
          }
        }

        Column {
          Layout.fillWidth: true
          Layout.alignment: Qt.AlignVCenter
          spacing: Style.space(2)

          Text {
            width: parent.width
            textFormat: Text.PlainText
            text: strings.t("title")
            color: body.foreground
            font.family: body.fontFamily
            font.pixelSize: Style.font.title
            font.bold: true
            elide: Text.ElideRight
          }

          Text {
            width: parent.width
            textFormat: Text.PlainText
            text: {
              if (!host.connected) {
                return Store.sanitizePlainText(host.bridgeError || strings.t("status.offlineHint"), 80)
              }
              var parts = [Store.sanitizePlainText(host.currentScene || strings.t("status.noScene"), 60)]
              if (host.streaming && host.recording) {
                parts.push(host.recordPaused
                  ? strings.t("status.paused").arg(host.recordTimecode)
                  : strings.t("status.rec").arg(host.recordTimecode))
              }
              if (host.streaming && host.streamSkippedFrames > 0) {
                parts.push(strings.t("status.dropped").arg(Commons.I18n.formatNumber(host.streamSkippedFrames)))
              }
              return parts.join(" · ")
            }
            color: host.streaming && host.streamSkippedFrames > 0 ? body.urgent : body.dim
            font.family: body.fontFamily
            font.pixelSize: Style.font.caption
            font.bold: host.streaming && host.streamSkippedFrames > 0
            elide: Text.ElideRight
          }
        }

        // Status pill & refresh button locked to identical height and centerline.
        Row {
          Layout.alignment: Qt.AlignVCenter
          spacing: Style.space(6)

          BorderSurface {
            id: heroStatusPill
            readonly property bool isUrgentPill: host.panicActive || (host.connected && (host.streaming || host.recording))
            readonly property bool isSafePill: !isUrgentPill && host.streamModeActive
            readonly property color pillTone: isUrgentPill ? body.urgent
              : isSafePill ? body.accent
              : body.dim

            implicitWidth: heroStatusText.implicitWidth + Style.space(14)
            implicitHeight: refreshBtn.implicitHeight
            anchors.verticalCenter: parent.verticalCenter
            radius: Style.cornerRadius
            color: isUrgentPill
              ? Qt.rgba(body.urgent.r, body.urgent.g, body.urgent.b, 0.16)
              : isSafePill
              ? Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.14)
              : "transparent"
            borderSpec: (isUrgentPill || isSafePill)
              ? Border.flat(Qt.rgba(pillTone.r, pillTone.g, pillTone.b, 0.7), 1)
              : Border.controlSpec("normal", body.foreground, body.accent)

            Text {
              id: heroStatusText
              anchors.centerIn: parent
              textFormat: Text.PlainText
              text: {
                if (host.panicActive) return strings.t("status.brb")
                if (host.connected) {
                  if (host.streaming) {
                    return host.streamReconnecting
                      ? strings.t("status.reconnecting")
                      : strings.t("status.live").arg(host.streamTimecode)
                  }
                  if (host.recording) {
                    return host.recordPaused
                      ? strings.t("status.paused").arg(host.recordTimecode)
                      : strings.t("status.rec").arg(host.recordTimecode)
                  }
                }
                if (host.streamModeActive) return strings.t("status.safe")
                return host.connected ? strings.t("status.ready") : strings.t("status.offline")
              }
              color: heroStatusPill.pillTone
              font.family: body.fontFamily
              font.pixelSize: Style.font.caption
              font.bold: true
            }
          }

          PanelActionButton {
            id: refreshBtn
            anchors.verticalCenter: parent.verticalCenter
            iconText: "\u{F0450}" // md-refresh
            tooltipText: strings.t("action.refresh")
            foreground: body.foreground
            fontFamily: body.fontFamily
            bordered: true
            onClicked: host.cmdRefresh()
          }
        }
      }

      PanelSeparator {
        width: parent.width
        foreground: body.foreground
      }

      // ==== 2. Privacy & Emergency (shown when bridge supports Stream Mode) ====
      Column {
        visible: host.streamModeSupported
        width: parent.width
        spacing: Style.space(10)

        SectionBar {
          width: parent.width
          title: strings.t("section.privacy")
          meta: "B · W · V"
        }

        // Emergency BRB Panic + Quick Cloak Window — flush 50/50 split.
        RowLayout {
          width: parent.width
          spacing: body.gridGap

          ActionTile {
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.preferredHeight: body.controlH
            tone: host.panicActive ? "danger-solid" : "urgent"
            iconText: "\u{F0ECC}" // md-shield_alert
            text: host.panicActive ? strings.t("privacy.brbActive") : strings.t("privacy.brb")
            shortcutHint: "B"
            tooltipText: strings.t("privacy.brbTooltip").arg(host.panicScene || "Be Right Back")
            onClicked: host.cmdTogglePanic(false)
          }

          ActionTile {
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.preferredHeight: body.controlH
            tone: host.focusedWindowCloaked ? "accent" : "normal"
            iconText: host.focusedWindowCloaked ? "\u{F0208}" : "\u{F0209}" // md-eye / md-eye_off
            text: host.focusedWindowCloaked ? strings.t("privacy.uncloak") : strings.t("privacy.cloak")
            shortcutHint: "W"
            tooltipText: strings.t("privacy.cloakTooltip")
            onClicked: host.cmdToggleWindowCloak(false)
          }
        }

        // Stream Mode privacy shield row (shares exact rails with Audio rows).
        AlignedToggleRow {
          id: streamModeRow
          readonly property bool hasChips: host.streamModeActive && (
            host.cloakedWindowCount > 0 || host.cloakedRuleCount > 0 ||
            host.dndActive || host.barCloaked || host.stayAwakeActive
          )
          width: parent.width
          prominent: host.streamModeActive
          alertTone: host.streamModeActive ? "accent" : "none"
          iconText: host.streamModeActive ? "\u{F0565}" : "\u{F099E}" // md-shield_check / md-shield_off
          iconColor: host.streamModeActive ? body.accent : body.dim
          title: strings.t("privacy.streamMode")
          subtitle: streamModeRow.hasChips ? ""
            : host.streamModeActive ? strings.t("privacy.hintActive")
            : host.streamModeMode === "auto" ? strings.t("privacy.hintAuto")
            : strings.t("privacy.hintOff")
          stateText: host.streamModeActive ? strings.t("privacy.stateSafe")
            : host.streamModeMode === "auto" ? strings.t("privacy.stateAuto")
            : strings.t("privacy.stateOff")
          stateColor: host.streamModeActive ? body.accent : body.dim
          stateBold: host.streamModeActive
          checked: host.streamModeActive
          onToggled: host.cmdToggleStreamMode(false)

          // Subtle privacy status chips shown directly inside the row when active.
          Flow {
            visible: streamModeRow.hasChips
            width: parent.width
            spacing: Style.space(4)

            StatusChip {
              visible: host.cloakedWindowCount > 0
              text: strings.t("privacy.chipCloaked").arg(Commons.I18n.formatNumber(host.cloakedWindowCount))
              toneColor: body.foreground
              filled: false
              fontSize: Math.max(9, Style.font.caption - 1)
              padH: Style.space(5)
              padV: Style.space(1)
            }

            StatusChip {
              visible: host.cloakedWindowCount === 0 && host.cloakedRuleCount > 0
              text: strings.t("privacy.chipRules").arg(Commons.I18n.formatNumber(host.cloakedRuleCount))
              toneColor: body.dim
              filled: false
              fontSize: Math.max(9, Style.font.caption - 1)
              padH: Style.space(5)
              padV: Style.space(1)
            }

            StatusChip {
              visible: host.dndActive
              text: strings.t("privacy.chipDnd")
              toneColor: body.dim
              filled: false
              fontSize: Math.max(9, Style.font.caption - 1)
              padH: Style.space(5)
              padV: Style.space(1)
            }

            StatusChip {
              visible: host.barCloaked
              text: strings.t("privacy.chipBar")
              toneColor: body.dim
              filled: false
              fontSize: Math.max(9, Style.font.caption - 1)
              padH: Style.space(5)
              padV: Style.space(1)
            }

            StatusChip {
              visible: host.stayAwakeActive
              text: strings.t("privacy.chipAwake")
              toneColor: body.dim
              filled: false
              fontSize: Math.max(9, Style.font.caption - 1)
              padH: Style.space(5)
              padV: Style.space(1)
            }
          }
        }

        PanelSeparator {
          width: parent.width
          foreground: body.foreground
        }
      }

      // ==== 3. Audio (OBS-only — Mic + Desktop locked to identical rails) ====
      SectionBar {
        width: parent.width
        title: strings.t("section.audio")
        meta: "M · D"
      }

      Column {
        width: parent.width
        spacing: Style.space(4)

        // OBS Mic — primary panic audio card.
        AlignedToggleRow {
          readonly property bool ready: host.connected && host.micAvailable
          width: parent.width
          prominent: true
          alertTone: ready && host.micMuted ? "urgent" : "none"
          iconText: ready && host.micMuted ? "\u{F036D}" : "\u{F036C}" // md-microphone_off / md-microphone
          iconColor: !ready ? body.dim : (host.micMuted ? body.urgent : body.accent)
          title: strings.t("audio.mic")
          subtitle: strings.t("audio.micHint")
          stateText: !ready ? "—" : (host.micMuted ? strings.t("audio.muted") : strings.t("audio.live"))
          stateColor: !ready ? body.dim : (host.micMuted ? body.urgent : body.accent)
          stateBold: ready
          checked: ready && !host.micMuted
          enabled: ready
          onToggled: host.cmdToggleMic(false)
        }

        // Desktop Audio — secondary row aligned pixel-for-pixel with OBS Mic.
        AlignedToggleRow {
          readonly property bool ready: host.connected && host.desktopAvailable
          width: parent.width
          prominent: false
          alertTone: ready && host.desktopMuted ? "urgent" : "none"
          iconText: ready && host.desktopMuted ? "\u{F0581}" : "\u{F057E}" // md-volume_off / md-volume_high
          iconColor: !ready ? body.dim : (host.desktopMuted ? body.urgent : body.foreground)
          title: strings.t("audio.desktop")
          stateText: !ready ? "—" : (host.desktopMuted ? strings.t("audio.muted") : strings.t("audio.live"))
          stateColor: !ready ? body.dim : (host.desktopMuted ? body.urgent : body.dim)
          stateBold: ready && host.desktopMuted
          checked: ready && !host.desktopMuted
          enabled: ready
          onToggled: host.cmdToggleDesktopAudio(false)
        }
      }

      PanelSeparator {
        width: parent.width
        foreground: body.foreground
      }

      // ==== 4. Scenes (Moved UP — #2 highest-frequency live control) ====
      SectionBar {
        width: parent.width
        title: strings.t("section.scenes")
        meta: "1–9"
      }

      Text {
        visible: !host.scenes || host.scenes.length === 0
        width: parent.width
        textFormat: Text.PlainText
        text: strings.t("scenes.empty")
        color: body.dim
        font.family: body.fontFamily
        font.pixelSize: Style.font.body
      }

      Flickable {
        id: sceneFlick
        visible: host.scenes && host.scenes.length > 0
        width: parent.width
        height: Math.min(sceneGrid.implicitHeight, Style.space(160))
        contentWidth: width
        contentHeight: sceneGrid.implicitHeight
        clip: true
        boundsBehavior: Flickable.StopAtBounds
        interactive: contentHeight > height

        Grid {
          id: sceneGrid
          width: parent.width
          columns: 2
          columnSpacing: body.gridGap
          rowSpacing: body.gridGap

          readonly property int leftColW: Math.floor((width - columnSpacing) / 2)
          readonly property int rightColW: width - leftColW - columnSpacing

          Repeater {
            model: host.scenes || []

            delegate: BorderSurface {
              id: sceneTile
              required property string modelData
              required property int index

              readonly property bool isCurrent: modelData === host.currentScene
              readonly property bool isCursor: index === body.sceneCursor && !isCurrent
              readonly property bool isHot: (sceneMouse.containsMouse || isCursor) && host.connected

              // Right column absorbs any 1px rounding remainder for a flush edge.
              width: index % 2 === 1 ? sceneGrid.rightColW : sceneGrid.leftColW
              height: Style.space(32)
              radius: Style.cornerRadius
              opacity: host.connected ? 1.0 : 0.45

              color: sceneMouse.pressed && host.connected
                ? Style.pressedFillFor(body.foreground, body.accent)
                : isCurrent
                ? Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.16)
                : isHot
                ? Style.hoverFillFor(body.foreground, body.accent)
                : body.subtleBg

              borderSpec: isCurrent
                ? Border.flat(Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.72), 1)
                : isHot
                ? Border.controlSpec("hover-cursor", body.foreground, body.accent)
                : Border.controlSpec("normal", body.foreground, body.accent)

              Behavior on color { ColorAnimation { duration: Style.duration(90) } }

              // Active scene accent rail along leading edge.
              Rectangle {
                visible: sceneTile.isCurrent
                anchors.left: parent.left
                anchors.top: parent.top
                anchors.bottom: parent.bottom
                anchors.margins: 1
                width: Style.space(3)
                color: body.accent
              }

              RowLayout {
                anchors.fill: parent
                anchors.leftMargin: Style.space(9)
                anchors.rightMargin: Style.space(8)
                spacing: Style.space(6)

                // Fixed-width hotkey index column.
                Text {
                  visible: sceneTile.index < 9
                  Layout.preferredWidth: Style.space(12)
                  Layout.alignment: Qt.AlignVCenter
                  horizontalAlignment: Text.AlignHCenter
                  textFormat: Text.PlainText
                  text: String(sceneTile.index + 1)
                  color: sceneTile.isCurrent ? body.accent : body.dim
                  font.family: body.fontFamily
                  font.pixelSize: Style.font.caption
                  font.bold: true
                }

                Text {
                  Layout.fillWidth: true
                  Layout.alignment: Qt.AlignVCenter
                  textFormat: Text.PlainText
                  text: Store.sanitizePlainText(sceneTile.modelData, 32)
                  color: sceneTile.isCurrent ? body.foreground : Qt.darker(body.foreground, 1.08)
                  font.family: body.fontFamily
                  font.pixelSize: Style.font.caption
                  font.bold: sceneTile.isCurrent
                  elide: Text.ElideRight
                }
              }

              MouseArea {
                id: sceneMouse
                anchors.fill: parent
                enabled: host.connected
                hoverEnabled: true
                cursorShape: host.connected ? Qt.PointingHandCursor : Qt.ArrowCursor
                onEntered: body.sceneCursor = sceneTile.index
                onClicked: host.cmdSwitchScene(sceneTile.modelData, false)
              }
            }
          }
        }
      }

      PanelSeparator {
        width: parent.width
        foreground: body.foreground
      }

      // ==== 5. Live Triggers (Shared height & aligned right button rail) ====
      SectionBar {
        width: parent.width
        title: strings.t("section.triggers")
        meta: host.lastChapter !== "" ? strings.t("chapter.last").arg(host.lastChapter) : "C · L"
      }

      // Chapter marker input + button — pixel-identical height & aligned rail.
      RowLayout {
        width: parent.width
        spacing: body.gridGap
        opacity: host.connected && host.recording ? 1.0 : 0.45

        TextField {
          id: chapterInput
          Layout.fillWidth: true
          Layout.preferredHeight: body.controlH
          foreground: body.foreground
          accent: body.accent
          placeholderText: host.recording ? strings.t("chapter.placeholder") : strings.t("chapter.notRecording")
          enabled: host.connected && host.recording
          verticalPadding: Style.space(4)
          onAccepted: body.submitChapter()
          Keys.onEscapePressed: body.forceActiveFocus()
        }

        Button {
          Layout.preferredWidth: body.trailingColW
          Layout.preferredHeight: body.controlH
          bordered: true
          foreground: body.foreground
          accent: body.accent
          fontFamily: body.fontFamily
          iconText: "\u{F00C4}" // md-bookmark_plus_outline
          text: strings.t("chapter.add")
          enabled: host.connected && host.recording
          onClicked: body.submitChapter()
        }
      }

      // Lower third trigger row + optional inline editor — same right rail.
      Column {
        width: parent.width
        spacing: body.gridGap

        RowLayout {
          width: parent.width
          spacing: body.gridGap
          opacity: host.connected && host.lowerThirdAvailable ? 1.0 : 0.45

          Button {
            Layout.fillWidth: true
            Layout.preferredHeight: body.controlH
            bordered: true
            active: host.lowerThirdVisible
            foreground: host.lowerThirdVisible ? body.accent : body.foreground
            accent: body.accent
            fontFamily: body.fontFamily
            iconText: "\u{F0B78}" // md-card_text_outline
            text: !host.lowerThirdAvailable ? strings.t("lowerThird.unavailable")
              : host.lowerThirdVisible ? strings.t("lowerThird.showing")
              : strings.t("lowerThird.show")
            enabled: host.connected && host.lowerThirdAvailable
            onClicked: body.handleLowerThirdButton()
          }

          Button {
            visible: host.connected && host.lowerThirdAvailable
            Layout.preferredWidth: body.trailingColW
            Layout.preferredHeight: body.controlH
            bordered: true
            active: body.editingLowerThird
            foreground: body.foreground
            accent: body.accent
            fontFamily: body.fontFamily
            iconText: "\u{F03EB}" // md-pencil
            text: strings.t("lowerThird.customize")
            onClicked: body.toggleLowerThirdEditor()
          }
        }

        Column {
          visible: body.editingLowerThird
          width: parent.width
          spacing: body.gridGap

          TextField {
            id: ltNameInput
            width: parent.width
            height: body.controlH
            foreground: body.foreground
            accent: body.accent
            placeholderText: strings.t("lowerThird.namePlaceholder")
            verticalPadding: Style.space(4)
            onAccepted: ltRoleInput.forceActiveFocus()
            Keys.onEscapePressed: {
              body.editingLowerThird = false
              body.forceActiveFocus()
            }
          }

          RowLayout {
            width: parent.width
            spacing: body.gridGap

            TextField {
              id: ltRoleInput
              Layout.fillWidth: true
              Layout.preferredHeight: body.controlH
              foreground: body.foreground
              accent: body.accent
              placeholderText: strings.t("lowerThird.rolePlaceholder")
              verticalPadding: Style.space(4)
              onAccepted: body.triggerLowerThirdWithEdits()
              Keys.onEscapePressed: {
                body.editingLowerThird = false
                body.forceActiveFocus()
              }
            }

            Button {
              Layout.preferredWidth: body.trailingColW
              Layout.preferredHeight: body.controlH
              bordered: true
              selected: true
              foreground: body.foreground
              accent: body.accent
              fontFamily: body.fontFamily
              text: strings.t("lowerThird.apply")
              onClicked: body.triggerLowerThirdWithEdits()
            }
          }
        }
      }

      PanelSeparator {
        width: parent.width
        foreground: body.foreground
      }

      // ==== 6. Broadcast & Recording (Safely separated at bottom) ====
      SectionBar {
        width: parent.width
        title: strings.t("section.output")
        meta: "S · R · P"
      }

      RowLayout {
        width: parent.width
        spacing: body.gridGap
        opacity: host.connected ? 1.0 : 0.45

        ActionTile {
          Layout.fillWidth: true
          Layout.preferredWidth: 1
          Layout.preferredHeight: body.controlH
          tone: !host.streaming ? "normal"
            : body.stopStreamArmed ? "danger-solid"
            : "urgent"
          iconText: host.streaming ? "\u{F0667}" : "\u{F1720}" // md-stop_circle / md-broadcast
          text: !host.streaming ? strings.t("output.startStream")
            : body.stopStreamArmed ? strings.t("output.confirmStopStream")
            : strings.t("output.stopStream")
          enabled: host.connected
          onClicked: body.handleStreamButton()
        }

        ActionTile {
          Layout.fillWidth: true
          Layout.preferredWidth: 1
          Layout.preferredHeight: body.controlH
          tone: !host.recording ? "normal"
            : body.stopRecordArmed ? "danger-solid"
            : "urgent"
          iconText: host.recording ? "\u{F0667}" : "\u{F0EC2}" // md-stop_circle / md-record_circle
          text: !host.recording ? strings.t("output.startRecord")
            : body.stopRecordArmed ? strings.t("output.confirmStopRecord")
            : strings.t("output.stopRecord")
          enabled: host.connected
          onClicked: body.handleRecordButton()
        }

        ActionTile {
          visible: host.recording
          Layout.preferredWidth: body.trailingColW
          Layout.preferredHeight: body.controlH
          tone: host.recordPaused ? "accent" : "normal"
          iconText: host.recordPaused ? "\u{F040D}" : "\u{F03E6}" // md-play_circle_outline / md-pause_circle_outline
          text: host.recordPaused ? strings.t("output.resume") : strings.t("output.pause")
          enabled: host.connected && host.recording
          onClicked: host.cmdToggleRecordPause(false)
        }
      }

      // ==== 7. Transient Notice + Footer Legend ====
      BorderSurface {
        visible: host.statusNotice !== ""
        width: parent.width
        implicitHeight: noticeText.implicitHeight + Style.space(8)
        radius: Style.cornerRadius
        color: host.statusNoticeIsError
          ? Qt.rgba(body.urgent.r, body.urgent.g, body.urgent.b, 0.14)
          : Qt.rgba(body.accent.r, body.accent.g, body.accent.b, 0.12)
        borderSpec: Border.flat(
          host.statusNoticeIsError ? body.urgent : body.accent,
          1
        )

        Text {
          id: noticeText
          anchors.left: parent.left
          anchors.right: parent.right
          anchors.verticalCenter: parent.verticalCenter
          anchors.leftMargin: body.padX
          anchors.rightMargin: body.padX
          textFormat: Text.PlainText
          text: host.statusNotice
          color: host.statusNoticeIsError ? body.urgent : body.accent
          font.family: body.fontFamily
          font.pixelSize: Style.font.caption
          font.bold: true
          elide: Text.ElideRight
        }
      }

      Text {
        width: parent.width
        textFormat: Text.PlainText
        text: host.streamModeSupported ? strings.t("footer.keys") : strings.t("footer.keysBasic")
        color: body.dim
        font.family: body.fontFamily
        font.pixelSize: Style.font.caption
        elide: Text.ElideRight
      }
    }
  }
}
