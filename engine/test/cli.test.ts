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
      micInput: "Mic/Aux",
      desktopInput: "Desktop Audio",
      lowerThirdSource: "Banner",
      panicScene: "Away",
    })
  })

  it("falls back to the defaults", () => {
    expect(parseArgs(["--watch"])).toEqual({
      command: "watch",
      micInput: undefined,
      desktopInput: undefined,
      lowerThirdSource: "Lower Third",
      panicScene: undefined,
    })
  })

  it("ignores unknown flags and empty values", () => {
    const args = parseArgs(["--status", "--nope", "--panic-scene=", "--mic-input", "   "])
    expect(args.command).toBe("status")
    expect(args.panicScene).toBeUndefined()
    expect(args.micInput).toBeUndefined()
  })

  it("ignores a value flag with nothing after it", () => {
    expect(parseArgs(["--watch", "--panic-scene"]).panicScene).toBeUndefined()
  })
})
