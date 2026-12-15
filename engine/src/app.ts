import { Layer } from "effect"
import { StreamModeEffects } from "./effects.ts"
import { Hygiene } from "./hygiene.ts"
import { Hyprland } from "./hyprland.ts"
import { Obs, type ObsOptions } from "./obs.ts"
import { RecoveryStore } from "./recovery.ts"

/**
 * Everything the engine needs except the outside world. It still requires
 * `FileSystem`, `Paths` and `Shell`, so a test can point those at a temp
 * directory and a scripted shell.
 */
export const engineLayer = (options: ObsOptions) => {
  const desktop = Layer.mergeAll(Hyprland.layer, Hygiene.layer).pipe(Layer.provideMerge(RecoveryStore.layer))
  const effects = StreamModeEffects.layer.pipe(Layer.provideMerge(desktop))
  return Layer.mergeAll(effects, Obs.layer(options))
}
