import QtQuick
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Store.js" as Store

PanelKeyCatcher {
  id: body

  required property var host
  property color foreground: Commons.Color.foreground
  property color urgent: Commons.Color.urgent
  property color accent: Commons.Color.accent
  property string fontFamily: Style.font.family

  signal dismiss()

  readonly property color dim: Qt.darker(foreground, 1.4)
  readonly property real gap: Style.space(8)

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

  function moveSceneCursor(dy) {
    var list = host.scenes || []
    if (list.length === 0) return
    if (sceneCursor < 0) sceneCursor = 0
    else sceneCursor = (sceneCursor + dy + list.length) % list.length
  }

  function activateSceneCursor() {
    var list = host.scenes || []
    if (sceneCursor >= 0 && sceneCursor < list.length) {
      host.cmdSwitchScene(list[sceneCursor], false)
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

  implicitWidth: Style.space(380)
  implicitHeight: mainCol.implicitHeight

  onCloseRequested: {
    if (editingLowerThird) {
      editingLowerThird = false
      body.forceActiveFocus()
    } else {
      body.dismiss()
    }
  }

  onMoveRequested: function(dx, dy) {
    if (dy !== 0) body.moveSceneCursor(dy)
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

  Column {
    id: mainCol
    width: parent.width
    spacing: Style.space(10)

    // ---- Header ----
    PanelHero {
      width: parent.width
      foreground: body.foreground
      fontFamily: body.fontFamily
      title: strings.t("title")
      detail: {
        if (!host.connected) return strings.t("status.offline")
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
        return strings.t("status.ready")
      }
      meta: {
        if (!host.connected) return Store.sanitizePlainText(host.bridgeError || "", 80)
        var parts = [Store.sanitizePlainText(host.currentScene || strings.t("status.noScene"), 60)]
        if (host.streaming && host.recording) {
          parts.push(strings.t("status.rec").arg(host.recordTimecode))
        }
        if (host.streaming && host.streamSkippedFrames > 0) {
          parts.push(strings.t("status.dropped").arg(Commons.I18n.formatNumber(host.streamSkippedFrames)))
        }
        return parts.join(" · ")
      }

      iconComponent: Text {
        textFormat: Text.PlainText
        text: host.barGlyph
        color: host.showUrgent ? body.urgent : body.foreground
        font.family: body.fontFamily
        font.pixelSize: Style.font.display
      }

      trailingControl: PanelActionButton {
        iconText: "\u{F0450}" // md-refresh
        tooltipText: strings.t("action.refresh")
        foreground: body.foreground
        fontFamily: body.fontFamily
        bordered: true
        onClicked: host.cmdRefresh()
      }
    }

    PanelSeparator {
      width: parent.width
      foreground: body.foreground
    }

    // ---- Audio (OBS-only) ----
    PanelSectionHeader {
      width: parent.width
      text: strings.t("section.audio")
      foreground: body.foreground
      fontFamily: body.fontFamily
    }

    // OBS Mic row (prominent, unmistakable OBS-only mute)
    Rectangle {
      width: parent.width
      implicitHeight: micRow.implicitHeight + Style.space(12)
      radius: Style.cornerRadius
      border.width: 1
      border.color: host.micMuted ? body.urgent : Qt.rgba(body.foreground.r, body.foreground.g, body.foreground.b, 0.2)
      color: host.micMuted ? Qt.rgba(body.urgent.r, body.urgent.g, body.urgent.b, 0.14) : "transparent"

      MouseArea {
        anchors.fill: parent
        cursorShape: host.connected && host.micAvailable ? Qt.PointingHandCursor : Qt.ArrowCursor
        enabled: host.connected && host.micAvailable
        onClicked: host.cmdToggleMic(false)
      }

      RowLayout {
        id: micRow
        anchors.left: parent.left
        anchors.right: parent.right
        anchors.verticalCenter: parent.verticalCenter
        anchors.margins: Style.space(8)
        spacing: Style.space(8)

        Text {
          textFormat: Text.PlainText
          text: host.micMuted ? "\u{F036D}" : "\u{F036C}"
          color: host.micMuted ? body.urgent : body.accent
          font.family: body.fontFamily
          font.pixelSize: Style.font.title
        }

        Column {
          Layout.fillWidth: true
          spacing: Style.space(1)

          Text {
            textFormat: Text.PlainText
            text: strings.t("audio.mic")
            color: body.foreground
            font.family: body.fontFamily
            font.pixelSize: Style.font.body
            font.bold: true
            elide: Text.ElideRight
            width: parent.width
          }

          Text {
            textFormat: Text.PlainText
            text: strings.t("audio.micHint")
            color: body.dim
            font.family: body.fontFamily
            font.pixelSize: Style.font.caption
            elide: Text.ElideRight
            width: parent.width
          }
        }

        Text {
          textFormat: Text.PlainText
          text: host.micMuted ? strings.t("audio.muted") : strings.t("audio.live")
          color: host.micMuted ? body.urgent : body.accent
          font.family: body.fontFamily
          font.pixelSize: Style.font.caption
          font.bold: true
        }

        ToggleSwitch {
          checked: !host.micMuted
          interactive: host.connected && host.micAvailable
          onToggled: host.cmdToggleMic(false)
        }
      }
    }

    // Desktop Audio row
    RowLayout {
      width: parent.width
      spacing: Style.space(8)
      opacity: host.connected && host.desktopAvailable ? 1.0 : 0.45

      Text {
        textFormat: Text.PlainText
        text: host.desktopMuted ? "\u{F0581}" : "\u{F057E}"
        color: host.desktopMuted ? body.urgent : body.foreground
        font.family: body.fontFamily
        font.pixelSize: Style.font.icon
      }

      Text {
        Layout.fillWidth: true
        textFormat: Text.PlainText
        text: strings.t("audio.desktop")
        color: body.foreground
        font.family: body.fontFamily
        font.pixelSize: Style.font.body
        elide: Text.ElideRight
      }

      Text {
        textFormat: Text.PlainText
        text: host.desktopMuted ? strings.t("audio.muted") : strings.t("audio.live")
        color: host.desktopMuted ? body.urgent : body.dim
        font.family: body.fontFamily
        font.pixelSize: Style.font.caption
        font.bold: host.desktopMuted
      }

      ToggleSwitch {
        checked: !host.desktopMuted
        interactive: host.connected && host.desktopAvailable
        onToggled: host.cmdToggleDesktopAudio(false)
      }
    }

    PanelSeparator {
      width: parent.width
      foreground: body.foreground
    }

    // ---- Broadcast & Recording Controls ----
    PanelSectionHeader {
      width: parent.width
      text: strings.t("section.output")
      foreground: body.foreground
      fontFamily: body.fontFamily
    }

    RowLayout {
      width: parent.width
      spacing: Style.space(6)
      opacity: host.connected ? 1.0 : 0.45

      Button {
        Layout.fillWidth: true
        bordered: true
        active: host.streaming
        selected: body.stopStreamArmed
        foreground: host.streaming ? body.urgent : body.foreground
        accent: host.streaming ? body.urgent : body.accent
        fontFamily: body.fontFamily
        iconText: host.streaming ? "\u{F0667}" : "\u{F1720}"
        text: !host.streaming ? strings.t("output.startStream")
          : body.stopStreamArmed ? strings.t("output.confirmStopStream")
          : strings.t("output.stopStream")
        enabled: host.connected
        onClicked: body.handleStreamButton()
      }

      Button {
        Layout.fillWidth: true
        bordered: true
        active: host.recording
        selected: body.stopRecordArmed
        foreground: host.recording ? body.urgent : body.foreground
        accent: host.recording ? body.urgent : body.accent
        fontFamily: body.fontFamily
        iconText: host.recording ? "\u{F0667}" : "\u{F0EC2}"
        text: !host.recording ? strings.t("output.startRecord")
          : body.stopRecordArmed ? strings.t("output.confirmStopRecord")
          : strings.t("output.stopRecord")
        enabled: host.connected
        onClicked: body.handleRecordButton()
      }

      Button {
        visible: host.recording
        bordered: true
        active: host.recordPaused
        foreground: body.foreground
        accent: body.accent
        fontFamily: body.fontFamily
        iconText: host.recordPaused ? "\u{F040D}" : "\u{F03E6}"
        text: host.recordPaused ? strings.t("output.resume") : strings.t("output.pause")
        enabled: host.connected && host.recording
        onClicked: host.cmdToggleRecordPause(false)
      }
    }

    PanelSeparator {
      width: parent.width
      foreground: body.foreground
    }

    // ---- Live Triggers (Chapter Marker + Lower Third) ----
    PanelSectionHeader {
      width: parent.width
      text: strings.t("section.triggers")
      foreground: body.foreground
      fontFamily: body.fontFamily
    }

    // Chapter marker input + add button
    Column {
      width: parent.width
      spacing: Style.space(4)

      RowLayout {
        width: parent.width
        spacing: Style.space(6)
        opacity: host.connected && host.recording ? 1.0 : 0.45

        TextField {
          id: chapterInput
          Layout.fillWidth: true
          foreground: body.foreground
          accent: body.accent
          placeholderText: host.recording ? strings.t("chapter.placeholder") : strings.t("chapter.notRecording")
          enabled: host.connected && host.recording
          verticalPadding: Style.space(5)
          onAccepted: body.submitChapter()
          Keys.onEscapePressed: body.forceActiveFocus()
        }

        Button {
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

      Text {
        visible: host.lastChapter !== ""
        width: parent.width
        textFormat: Text.PlainText
        text: strings.t("chapter.last").arg(host.lastChapter)
        color: body.dim
        font.family: body.fontFamily
        font.pixelSize: Style.font.caption
        elide: Text.ElideRight
      }
    }

    // Lower third trigger row + optional inline text edit
    Column {
      width: parent.width
      spacing: Style.space(6)

      RowLayout {
        width: parent.width
        spacing: Style.space(6)
        opacity: host.connected && host.lowerThirdAvailable ? 1.0 : 0.45

        Button {
          Layout.fillWidth: true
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
          bordered: true
          active: body.editingLowerThird
          foreground: body.foreground
          accent: body.accent
          fontFamily: body.fontFamily
          text: strings.t("lowerThird.customize")
          onClicked: body.toggleLowerThirdEditor()
        }
      }

      Column {
        visible: body.editingLowerThird
        width: parent.width
        spacing: Style.space(4)

        TextField {
          id: ltNameInput
          width: parent.width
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
          spacing: Style.space(6)

          TextField {
            id: ltRoleInput
            Layout.fillWidth: true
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

    // ---- Scenes ----
    PanelSectionHeader {
      width: parent.width
      text: strings.t("section.scenes")
      foreground: body.foreground
      fontFamily: body.fontFamily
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
      height: Math.min(sceneGrid.implicitHeight, Style.space(188))
      contentWidth: width
      contentHeight: sceneGrid.implicitHeight
      clip: true
      interactive: contentHeight > height

      Grid {
        id: sceneGrid
        width: parent.width
        columns: 2
        columnSpacing: Style.space(6)
        rowSpacing: Style.space(6)

        Repeater {
          model: host.scenes || []

          delegate: Button {
            required property string modelData
            required property int index

            readonly property bool isCurrent: modelData === host.currentScene
            width: Math.floor((sceneGrid.width - sceneGrid.columnSpacing) / 2)
            bordered: true
            leftAlign: true
            selected: isCurrent
            hasCursor: index === body.sceneCursor
            foreground: isCurrent ? body.accent : body.foreground
            accent: body.accent
            fontFamily: body.fontFamily
            fontSize: Style.font.caption
            text: (index < 9 ? (String(index + 1) + "  ") : "") + Store.sanitizePlainText(modelData, 28)
            enabled: host.connected
            onClicked: host.cmdSwitchScene(modelData, false)
            onHovered: function(h) { if (h) body.sceneCursor = index }
          }
        }
      }
    }

    // ---- Status Notice / Hotkey Footer ----
    Text {
      visible: host.statusNotice !== ""
      width: parent.width
      textFormat: Text.PlainText
      text: host.statusNotice
      color: host.statusNoticeIsError ? body.urgent : body.accent
      font.family: body.fontFamily
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }

    Text {
      width: parent.width
      textFormat: Text.PlainText
      text: strings.t("footer.keys")
      color: body.dim
      font.family: body.fontFamily
      font.pixelSize: Style.font.caption
      elide: Text.ElideRight
    }
  }
}
