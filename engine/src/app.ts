import { Layer } from "effect"
import { DuckEffects } from "./duck.ts"
import { StreamModeEffects } from "./effects.ts"
import { Hex, type HexOptions } from "./hex.ts"
import { Hygiene } from "./hygiene.ts"
import { Hyprland } from "./hyprland.ts"
import { Obs, type ObsOptions } from "./obs.ts"
import { RecoveryStore } from "./recovery.ts"

/**
 * Everything the engine needs except the outside world. It still requires
 * `FileSystem`, `Paths` and `Shell`, so a test can point those at a temp
 * directory and a scripted shell.
 */
export const engineLayer = (options: ObsOptions & HexOptions) => {
  const recovery = RecoveryStore.layer
  const desktop = Layer.mergeAll(Hyprland.layer, Hygiene.layer).pipe(Layer.provideMerge(recovery))
  const effects = StreamModeEffects.layer.pipe(Layer.provideMerge(desktop))
  const obs = Obs.layer(options)
  const hex = Hex.layer(options)
  const duck = DuckEffects.layer.pipe(Layer.provideMerge(Layer.mergeAll(obs, hex, recovery)))
  return Layer.mergeAll(effects, duck)
}
