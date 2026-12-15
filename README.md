# OBS Stream Controls

An [Omarchy](https://omarchy.org) bar widget and keyboard-driven control panel for OBS Studio over direct OBS WebSocket v5 (`ws://127.0.0.1:4455`), with no Python packages to install.

![OBS Stream Controls preview](preview.png)

Plugin ID: `io.github.justcarlson.obs-stream`

## Features

- **OBS-only Mic Mute**: toggles your OBS microphone input (`ToggleInputMute`) without touching PipeWire, so system dictation and other desktop apps keep receiving your microphone while your stream is muted.
- **Hex Dictation Audio Ducking**: lowers the OBS desktop audio input while [Hex](https://hex.kitlangton.com) records a dictation (multiplying the current volume by Hex's `recording_duck_volume`, falling back to `0.2`) and restores the exact prior volume afterward without changing mute state. Stays quietly off when Hex is not installed, respects manual volume changes made during a duck, and recovers cleanly across OBS reconnects or engine restarts.
- **Unmistakable Bar Status**: shows `LIVE MM:SS`, `LIVE·REC MM:SS`, `REC MM:SS`, `PAUSED MM:SS`, or `MUTED MM:SS` in the bar's urgent color when live, recording, or muted, and stays quiet and dimmed when OBS is closed.
- **Scene Switcher**: two-column scene grid (automatically hides helper scenes named `[Like This]`) with `1`–`9` keyboard shortcuts and global next/previous scene hotkeys.
- **Safe Stream & Recording Controls**: two-step stop confirmation inside the panel to prevent accidentally ending a live broadcast, plus Pause/Resume for recordings.
- **Recording Chapter Markers**: insert unnamed or titled chapter markers (`CreateRecordChapter`) during active recordings from the panel, right-click on the bar pill, or a global hotkey.
- **Lower-Third Trigger**: trigger a `Lower Third` browser source in the active scene with automatic replay, auto-hide after `hold` seconds, and optional inline Name/Role editing.
- **Multi-Monitor Aware**: runs a single shared event-driven WebSocket worker across all monitors and always opens the panel on the focused Hyprland monitor.

## Requirements & External Dependencies

- **OBS Studio 28+** with its built-in WebSocket server enabled:
  OBS Studio → **Tools → WebSocket Server Settings → Enable WebSocket server**.
- **[Bun](https://bun.sh) 1.4+** runs the Stream Mode engine (`bin/obs-stream-bridge`). A compiled `bin/obs-stream-engine` (built with `just build`) needs no Bun at run time.
- **Python 3** (standard library only) still runs the original `bin/obs-bridge.py`, which stays in the repo unchanged.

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
o.bind("SUPER + ALT + B", "OBS BRB panic curtain", "omarchy-shell io.github.justcarlson.obs-stream togglePanic")
o.bind("SUPER + ALT + V", "OBS Toggle privacy stream mode", "omarchy-shell io.github.justcarlson.obs-stream toggleStreamMode")
o.bind("SUPER + ALT + W", "OBS Cloak focused window", "omarchy-shell io.github.justcarlson.obs-stream toggleWindowCloak")
```

### Bar & Panel Shortcuts

- **Bar left-click**: open/close panel
- **Bar middle-click**: instant OBS-only mic mute toggle
- **Bar right-click**: add chapter marker while recording (otherwise toggle panel)
- **Inside panel**: `B` BRB panic · `V` stream mode · `W` cloak focused window · `M` mic mute · `D` desktop audio · `1`–`9` switch scene · `Up`/`Down` + `Enter` select scene · `C` focus chapter input (`Shift+C` quick chapter) · `L` lower third · `R` record · `P` pause/resume recording · `S` stream (press twice to confirm stop) · `Esc` close

### IPC Reference

All actions are exposed via `omarchy-shell io.github.justcarlson.obs-stream <method>`:

`toggle`, `open`, `close`, `toggleMic`, `muteMic`, `unmuteMic`, `toggleDesktopAudio`, `switchScene <name>`, `nextScene`, `prevScene`, `toggleRecord`, `toggleRecordPause`, `toggleStream`, `addChapter [name]`, `triggerLowerThird`, `hideLowerThird`, `toggleStreamMode`, `enableStreamMode`, `disableStreamMode`, `togglePanic`, `toggleWindowCloak`, `refresh`.

## Stream Mode

Stream Mode keeps private things off your stream. The engine (`bin/obs-stream-bridge --watch`) speaks the same NDJSON protocol as the Python bridge, plus the Stream Mode fields and commands below.

**Modes** (`streamModeMode`):

- `auto` (default): Stream Mode turns on when OBS starts streaming or recording and off when both stop.
- `manual`: stays on until you turn it off. Stopping OBS never turns it off.
- `off`: never turns on by itself. A privacy config with `"autoActivate": false` starts in this mode.

**While Stream Mode is on**, the engine:

- hides the Omarchy bar cleanly via `omarchy-toggle-bar` (full-bleed desktop capture with no black top strip);
- cloaks ephemeral secret overlays (`omacast`, clipboard, polkit, fingerprint, Wi-Fi QR, reminders), password managers, chat apps, and mail or secret-looking window titles from screen capture using live Hyprland rules (`hyprctl eval`, never `hyprctl reload`);
- turns on Do Not Disturb, dismisses visible notification toasts, enables stay-awake, and mutes chat apps in PipeWire (muted by you before: left alone);
- resets night light so colors match on stream.

Everything it changed goes back when Stream Mode ends. Before it changes anything it saves a private recovery file (`~/.local/state/omarchy/obs-stream-mode.json`, mode `0600`). If the engine crashes, the next start undoes what was left. A summary for other tools is kept in `~/.local/state/omarchy/stream-mode.json` (`active`, `mode`, `panicActive`, `cloakedRuleCount`, `cloakedWindowCount`, `updatedAt`).

**Panic** switches OBS to your panic scene (default `Be Right Back`) and mutes the OBS mic. It never touches PipeWire. Toggling it again, stopping the stream, turning Stream Mode off or losing OBS puts the old scene and mic state back.

### Privacy config (optional)

Create `~/.config/omarchy/obs-stream-privacy.json`. Every key is optional. A missing or invalid file gives the safe defaults.

```json
{
  "autoActivate": true,
  "cloakBar": true,
  "dnd": true,
  "stayAwake": true,
  "disableNightlight": true,
  "extraLayers": ["my-overlay"],
  "extraWindowClasses": ["MyChatApp"],
  "extraWindowTitles": ["Payroll"],
  "disableDefaultLayers": false,
  "disableDefaultWindows": false,
  "muteChatAudio": true,
  "panicScene": "Be Right Back",
  "duckOnDictation": true
}
```

`extraLayers` are layer-shell namespaces, matched exactly. `extraWindowClasses` and `extraWindowTitles` are case-insensitive regular expressions (classes match the whole class, titles match anywhere). The engine escapes every value before it reaches Hyprland, so a pattern can never run as code.

`duckOnDictation` (default `true`) ducks OBS's configured `desktopInput` while Hex is recording a dictation (`hex logs -n 0 --follow`), even when Stream Mode itself is idle. Set an optional `"duckVolume"` number (`0`–`1`) to override Hex's `recording_duck_volume` setting (default fallback `0.2`). Before ducking, the prior volume is saved in `~/.local/state/omarchy/obs-stream-mode.json` so a crash or OBS reconnect never leaves desktop audio stuck lowered.

### Engine commands

Send one JSON object per line on the engine's standard input. Each gets `{"type":"action","action":...,"ok":...,"message":...,"notify":...}` back.

| Command | Effect |
| --- | --- |
| `{"cmd":"toggle_stream_mode"}` | Off to `manual`, on to `off`. |
| `{"cmd":"set_stream_mode","mode":"auto"}` | `off`, `auto` or `manual`. |
| `{"cmd":"toggle_panic"}` | Engage or clear panic. Needs OBS running. |
| `{"cmd":"toggle_window_cloak"}` | Hide or show the focused window from capture. |
| `{"cmd":"hypr_reloaded"}` | Re-apply the rules after a Hyprland config reload. No reply. |

Add `"notify": true` to any command to ask the panel for a desktop notification. State messages carry `streamModeActive`, `streamModeMode`, `streamModeAutoActivate`, `panicActive`, `panicScene`, `cloakedRuleCount`, `cloakedWindowCount`, `focusedWindowCloaked`, `dndActive`, `stayAwakeActive` and `barCloaked` next to the existing OBS fields. `obs-stream-bridge --status` prints one state as JSON and exits.

## Development

```bash
just setup   # bun install --frozen-lockfile, patch tsc with the Effect language service
just check   # typecheck, lint, format, tests, Python bridge tests, build
```

Tests run through `@effect/vitest` on Bun against a real local WebSocket OBS server and a fake desktop. Do not run them with `bun test`.

## Removal

Remove the plugin and its bar entry:

```bash
omarchy plugin remove io.github.justcarlson.obs-stream
```

If you added optional keybindings to `~/.config/hypr/bindings.lua`, delete those lines and run `hyprctl reload`.

## License

[MIT](LICENSE)
