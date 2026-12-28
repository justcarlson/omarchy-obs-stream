import { cleanStr } from "./text.ts"

export interface CliArgs {
  readonly command: "watch" | "status" | "help" | "usage"
  readonly error: string | undefined
  readonly micInput: string | undefined
  readonly desktopInput: string | undefined
  readonly lowerThirdSource: string
  readonly panicScene: string | undefined
}

export const formatUsage = (program = "obs-stream-bridge"): string =>
  `usage: ${program} (--watch | --status) [--mic-input NAME] [--desktop-input NAME] ` +
  "[--lower-third-source NAME] [--panic-scene NAME]\n"

const VALUE_FLAGS = ["--mic-input", "--desktop-input", "--lower-third-source", "--panic-scene"] as const

const usageError = (error: string): CliArgs => ({
  command: "usage",
  error,
  micInput: undefined,
  desktopInput: undefined,
  lowerThirdSource: "Lower Third",
  panicScene: undefined,
})

/** Strictly parse CLI flags. Rejects unknown flags, conflicts, and missing/flag-like values. */
export const parseArgs = (args: ReadonlyArray<string>): CliArgs => {
  const values = new Map<string, string>()
  let mode: "watch" | "status" | undefined
  let wantHelp = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ""
    if (arg === "--help" || arg === "-h") {
      wantHelp = true
      continue
    }
    if (arg === "--watch" || arg === "--status") {
      const requested = arg === "--watch" ? "watch" : "status"
      if (mode !== undefined && mode !== requested) {
        return usageError("Choose either --watch or --status, not both")
      }
      mode = requested
      continue
    }
    const flag = VALUE_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`))
    if (flag === undefined) {
      return usageError(`Unknown argument: ${arg}`)
    }
    if (arg === flag) {
      const next = args[index + 1]
      if (next === undefined || next.startsWith("--") || next === "-h") {
        return usageError(`Missing value for ${flag}`)
      }
      values.set(flag, next)
      index++
    } else {
      values.set(flag, arg.slice(flag.length + 1))
    }
  }

  const optional = (flag: string) => {
    const value = cleanStr(values.get(flag) ?? "", 120)
    return value === "" ? undefined : value
  }
  const command: CliArgs["command"] = wantHelp ? "help" : (mode ?? "usage")
  return {
    command,
    error: undefined,
    micInput: optional("--mic-input"),
    desktopInput: optional("--desktop-input"),
    lowerThirdSource: optional("--lower-third-source") ?? "Lower Third",
    panicScene: optional("--panic-scene"),
  }
}
