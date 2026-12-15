import { Context, Effect, Layer } from "effect"

export interface PathsShape {
  /** Candidate OBS WebSocket config files, first readable one wins. */
  readonly obsConfigCandidates: ReadonlyArray<string>
  /** `~/.config/omarchy/obs-stream-privacy.json` */
  readonly privacyConfig: string
  /** `~/.local/state/omarchy/obs-stream-mode.json` (crash-recovery snapshot, mode 0600) */
  readonly snapshot: string
  /** `~/.local/state/omarchy/stream-mode.json` (public Phase-2 status) */
  readonly status: string
}

export const pathsFromEnv = (env: Readonly<Record<string, string | undefined>>): PathsShape => {
  const home = env["HOME"] ?? "/"
  const configHome = env["XDG_CONFIG_HOME"] ?? `${home}/.config`
  const stateHome = env["XDG_STATE_HOME"] ?? `${home}/.local/state`
  const override = env["OBS_WS_CONFIG"]
  return {
    obsConfigCandidates:
      override !== undefined && override !== ""
        ? [override]
        : [
            `${home}/.config/obs-studio/plugin_config/obs-websocket/config.json`,
            `${home}/.var/app/com.obsproject.Studio/config/obs-studio/plugin_config/obs-websocket/config.json`,
          ],
    privacyConfig: `${configHome}/omarchy/obs-stream-privacy.json`,
    snapshot: `${stateHome}/omarchy/obs-stream-mode.json`,
    status: `${stateHome}/omarchy/stream-mode.json`,
  }
}

/** Where config and state live. Tests redirect everything into a temp directory. */
export class Paths extends Context.Service<Paths, PathsShape>()("omarchy-obs-stream/Paths") {
  static readonly layer = Layer.effect(
    Paths,
    Effect.sync(() => Paths.of(pathsFromEnv(process.env))),
  )

  static readonly layerFor = (paths: PathsShape) => Layer.succeed(Paths, Paths.of(paths))
}
