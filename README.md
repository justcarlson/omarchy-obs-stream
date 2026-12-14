# OBS Stream Controls

An [Omarchy](https://omarchy.org) bar widget and keyboard-driven control panel for OBS Studio over direct OBS WebSocket v5 (`ws://127.0.0.1:4455`), with zero external Python dependencies.

![OBS Stream Controls preview](preview.png)

Plugin ID: `io.github.justcarlson.obs-stream`

## Features

- **OBS-only Mic Mute**: toggles your OBS microphone input (`ToggleInputMute`) without touching PipeWire, so system dictation and other desktop apps keep receiving your microphone while your stream is muted.
- **Unmistakable Bar Status**: shows `LIVE MM:SS`, `LIVE·REC MM:SS`, `REC MM:SS`, `PAUSED MM:SS`, or `MUTED MM:SS` in the bar's urgent color when live, recording, or muted, and stays quiet and dimmed when OBS is closed.
- **Scene Switcher**: two-column scene grid (automatically hides helper scenes named `[Like This]`) with `1`–`9` keyboard shortcuts and global next/previous scene hotkeys.
- **Safe Stream & Recording Controls**: two-step stop confirmation inside the panel to prevent accidentally ending a live broadcast, plus Pause/Resume for recordings.
- **Recording Chapter Markers**: insert unnamed or titled chapter markers (`CreateRecordChapter`) during active recordings from the panel, right-click on the bar pill, or a global hotkey.
- **Lower-Third Trigger**: trigger a `Lower Third` browser source in the active scene with automatic replay, auto-hide after `hold` seconds, and optional inline Name/Role editing.
- **Multi-Monitor Aware**: runs a single shared event-driven WebSocket worker across all monitors and always opens the panel on the focused Hyprland monitor.

## Requirements & External Dependencies

- **OBS Studio 28+** with its built-in WebSocket server enabled:
  OBS Studio → **Tools → WebSocket Server Settings → Enable WebSocket server**.
- **Python 3** (standard library only — no `pip` packages required; Python is already present with Omarchy/OBS).

The plugin reads the local WebSocket port and password from OBS Studio's own config (`~/.config/obs-studio/plugin_config/obs-websocket/config.json`, or the Flatpak equivalent) in memory and never prints or logs credentials.

## Installation

```bash
omarchy plugin add https://github.com/justcarlson/omarchy-obs-stream --enable
```

By default the widget installs into the `centerBegin` bar section (just left of the clock). To move it elsewhere:

```bash
omarchy bar move io.github.justcarlson.obs-stream --section right
```

## Configuration (Optional)

The plugin auto-detects common OBS audio inputs (`Mic`, `Mic/Aux`, `Desktop Audio`) and looks for a source named `Lower Third`. To specify custom OBS source names, add options to the widget entry in `~/.config/omarchy/shell.json`:

```json
{
  "id": "io.github.justcarlson.obs-stream",
  "micInput": "Mic",
  "desktopInput": "Desktop Audio",
  "lowerThirdSource": "Lower Third"
}
```

## Optional Hyprland Hotkeys

This plugin never modifies your Hyprland config automatically. To add global hotkeys, append any of the following bindings to `~/.config/hypr/bindings.lua` and run `hyprctl reload`:

```lua
-- OBS Stream Controls (io.github.justcarlson.obs-stream)
o.bind("SUPER + ALT + O", "OBS Studio controls", { panel = "io.github.justcarlson.obs-stream" })
o.bind("SUPER + ALT + M", "OBS Mic mute (OBS only)", "omarchy-shell io.github.justcarlson.obs-stream toggleMic")
o.bind("SUPER + ALT + C", "OBS Add chapter marker", "omarchy-shell io.github.justcarlson.obs-stream addChapter")
o.bind("SUPER + ALT + T", "OBS Trigger lower third", "omarchy-shell io.github.justcarlson.obs-stream triggerLowerThird")
o.bind("SUPER + ALT + R", "OBS Toggle recording", "omarchy-shell io.github.justcarlson.obs-stream toggleRecord")
o.bind("SUPER + ALT + N", "OBS Next scene", "omarchy-shell io.github.justcarlson.obs-stream nextScene")
o.bind("SUPER + ALT + P", "OBS Previous scene", "omarchy-shell io.github.justcarlson.obs-stream prevScene")
```

### Bar & Panel Shortcuts

- **Bar left-click**: open/close panel
- **Bar middle-click**: instant OBS-only mic mute toggle
- **Bar right-click**: add chapter marker while recording (otherwise toggle panel)
- **Inside panel**: `M` mic mute · `D` desktop audio · `1`–`9` switch scene · `Up`/`Down` + `Enter` select scene · `C` focus chapter input (`Shift+C` quick chapter) · `L` lower third · `R` record · `P` pause/resume recording · `S` stream (press twice to confirm stop) · `Esc` close

### IPC Reference

All actions are exposed via `omarchy-shell io.github.justcarlson.obs-stream <method>`:

`toggle`, `open`, `close`, `toggleMic`, `muteMic`, `unmuteMic`, `toggleDesktopAudio`, `switchScene <name>`, `nextScene`, `prevScene`, `toggleRecord`, `toggleRecordPause`, `toggleStream`, `addChapter [name]`, `triggerLowerThird`, `hideLowerThird`, `refresh`.

## Removal

Remove the plugin and its bar entry:

```bash
omarchy plugin remove io.github.justcarlson.obs-stream
```

If you added optional keybindings to `~/.config/hypr/bindings.lua`, delete those lines and run `hyprctl reload`.

## License

[MIT](LICENSE)
