import { cleanStr } from "./text.ts"

export interface CliArgs {
  readonly command: "watch" | "status" | "usage"
  readonly micInput: string | undefined
  readonly desktopInput: string | undefined
  readonly lowerThirdSource: string
  readonly panicScene: string | undefined
}

const VALUE_FLAGS = ["--mic-input", "--desktop-input", "--lower-third-source", "--panic-scene"] as const

/** `--flag value` and `--flag=value` both work. Unknown flags are ignored, like the Python bridge. */
export const parseArgs = (args: ReadonlyArray<string>): CliArgs => {
  const values = new Map<string, string>()
  let command: CliArgs["command"] = "usage"
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ""
    if (arg === "--watch") command = "watch"
    else if (arg === "--status") command = "status"
    else {
      const flag = VALUE_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`))
      if (flag === undefined) continue
      if (arg === flag) {
        const next = args[index + 1]
        if (next !== undefined) {
          values.set(flag, next)
          index++
        }
      } else {
        values.set(flag, arg.slice(flag.length + 1))
      }
    }
  }
  const optional = (flag: string) => {
    const value = cleanStr(values.get(flag) ?? "", 120)
    return value === "" ? undefined : value
  }
  return {
    command,
    micInput: optional("--mic-input"),
    desktopInput: optional("--desktop-input"),
    lowerThirdSource: optional("--lower-third-source") ?? "Lower Third",
    panicScene: optional("--panic-scene"),
  }
}
