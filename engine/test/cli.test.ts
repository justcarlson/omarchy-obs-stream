/**
 * The command line parser, through its public function.
 *
 * Test-bar gates (see PR body): black-box (input list in, parsed options out)
 * and failure paths (no command, empty and dangling flags). No source-text
 * checks and no count floors.
 */
import { describe, expect, it } from "@effect/vitest"
import { parseArgs } from "../src/cli.ts"

describe("parseArgs", () => {
  it("shows usage with no command", () => {
    expect(parseArgs([]).command).toBe("usage")
    expect(parseArgs(["--mic-input", "Mic"]).command).toBe("usage")
  })

  it("picks watch or status", () => {
    expect(parseArgs(["--watch"]).command).toBe("watch")
    expect(parseArgs(["--status"]).command).toBe("status")
  })

  it("reads flags with a space or an equals sign", () => {
    const args = parseArgs([
      "--watch",
      "--mic-input",
      "Mic/Aux",
      "--desktop-input=Desktop Audio",
      "--lower-third-source",
      "Banner",
      "--panic-scene=Away",
    ])
    expect(args).toEqual({
      command: "watch",
      error: undefined,
      micInput: "Mic/Aux",
      desktopInput: "Desktop Audio",
      lowerThirdSource: "Banner",
      panicScene: "Away",
    })
  })

  it("falls back to the defaults", () => {
    expect(parseArgs(["--watch"])).toEqual({
      command: "watch",
      error: undefined,
      micInput: undefined,
      desktopInput: undefined,
      lowerThirdSource: "Lower Third",
      panicScene: undefined,
    })
  })

  it("supports --help and -h without a mode flag", () => {
    expect(parseArgs(["--help"]).command).toBe("help")
    expect(parseArgs(["-h"]).command).toBe("help")
  })

  it("accepts explicit empty values and whitespace as unset", () => {
    const args = parseArgs(["--status", "--panic-scene=", "--mic-input", "   "])
    expect(args.command).toBe("status")
    expect(args.error).toBeUndefined()
    expect(args.panicScene).toBeUndefined()
    expect(args.micInput).toBeUndefined()
  })

  it("rejects unknown flags, conflicts, dangling flags, and flag-like values", () => {
    expect(parseArgs(["--status", "--nope"])).toMatchObject({
      command: "usage",
      error: "Unknown argument: --nope",
    })
    expect(parseArgs(["--status", "--watch"])).toMatchObject({
      command: "usage",
      error: "Choose either --watch or --status, not both",
    })
    expect(parseArgs(["--watch", "--panic-scene"])).toMatchObject({
      command: "usage",
      error: "Missing value for --panic-scene",
    })
    expect(parseArgs(["--mic-input", "--watch"])).toMatchObject({
      command: "usage",
      error: "Missing value for --mic-input",
    })
    expect(parseArgs(["--watch", "--desktop-input", "-q"])).toMatchObject({
      command: "usage",
      error: "Missing value for --desktop-input",
    })
    expect(parseArgs(["--watch", "--desktop-input=-q"])).toMatchObject({
      command: "watch",
      error: undefined,
      desktopInput: "-q",
    })
    expect(parseArgs(["--watch=false"])).toMatchObject({
      command: "usage",
      error: "Unknown argument: --watch=false",
    })
  })
})
