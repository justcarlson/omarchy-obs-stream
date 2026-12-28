/**
 * Security: nothing the user (or a hostile config file) puts in a privacy rule
 * may become Lua code. The engine hands Hyprland a Lua chunk, so the chunk is
 * read back with a strict Lua string reader (`readLua`) and must have exactly
 * the expected shape: one allowed statement per rule, with every value inside
 * its string literal.
 *
 * Test-bar gates (see PR body): black-box (only `buildPlan`, `enableChunk`,
 * `disableChunk` and the engine are called), real boundary (the same strict
 * reader the fake desktop uses to accept or refuse a chunk) and failure paths
 * (hostile input). No source-text checks and no count floors.
 */
import { Effect } from "effect"
import { describe, expect, it } from "@effect/vitest"
import { buildPlan, disableChunk, enableChunk, luaString, planRuleNames, ruleCount } from "../src/hyprland.ts"
import { live, makeEnv, startConnected } from "./support/harness.ts"
import { readLua } from "./support/desktop.ts"

const ALLOWED = [
  "hl.layer_rule({ name = S, match = { namespace = S }, no_screen_share = true, enabled = true })",
  /^hl\.window_rule\(\{ name = S, match = \{ (class|title|tag) = S \}, no_screen_share = true, enabled = true \}\)$/,
]

const allowedOn = (skeleton: string) =>
  ALLOWED.some((shape) => (typeof shape === "string" ? shape === skeleton : shape.test(skeleton)))

/** Hostile values: each one tries to leave its string literal or start a new statement. */
const HOSTILE: ReadonlyArray<string> = [
  '"); os.execute("touch /tmp/pwned") --',
  '" }, no_screen_share = false }) hl.exec_cmd("id") hl.window_rule({ name = "x',
  'line one\nhl.exec_cmd("id")',
  "carriage\r\nreturn",
  "]] .. os.execute('id') .. [[",
  "]==] os.execute('id') --[==[",
  "back\\slash\\",
  '\\"); os.execute("id") --',
  "nul\u0000byte",
  "bell\u0007 and del\u007f",
  "tab\tseparated",
  "unicode éñ 日本語 😀   ",
  "--[[ comment start",
  "'single' and `back` and $(id) and ${HOME}",
  "%s %d %%",
  "\\0 \\x41 \\u{41} \\z",
]

describe("luaString", () => {
  it("round-trips every character a user could type", () => {
    const everything = Array.from({ length: 256 }, (_, code) => String.fromCharCode(code)).join("")
    const chunk = `f(${luaString(everything)})`
    const read = readLua(chunk)
    expect(read.skeleton).toBe("f(S)")
    expect(read.strings).toEqual([everything])
  })

  it.each(HOSTILE.map((value) => [JSON.stringify(value).slice(0, 50), value] as const))(
    "keeps %s inside its literal",
    (_label, value) => {
      const read = readLua(`f(${luaString(value)})`)
      expect(read.skeleton).toBe("f(S)")
      expect(read.strings).toEqual([value])
    },
  )

  it("never emits a raw line break or NUL", () => {
    const quoted = luaString(HOSTILE.join("\n"))
    for (const raw of ["\n", "\r", "\u0000"]) expect(quoted.includes(raw)).toBe(false)
  })
})

describe("cloak chunk", () => {
  const plan = buildPlan({
    extraLayers: [...HOSTILE],
    extraWindowClasses: [...HOSTILE],
    extraWindowTitles: [...HOSTILE],
  })
  const lines = enableChunk(plan).split("\n")

  it("has exactly one allowed statement per rule", () => {
    expect(lines).toHaveLength(ruleCount(plan))
    for (const line of lines) {
      const read = readLua(line)
      expect(allowedOn(read.skeleton), line.slice(0, 120)).toBe(true)
    }
  })

  it("carries every rule name and pattern as data, unchanged", () => {
    const decoded = lines.map((line) => readLua(line).strings)
    const expected = [
      ...plan.layers.map((rule) => [rule.name, rule.pattern]),
      ...plan.windows.map((rule) => [
        rule.name,
        rule.kind === "tag"
          ? rule.source
          : rule.kind === "title"
            ? `(?i).*(?:${rule.source}).*`
            : `(?i)${rule.source}`,
      ]),
    ]
    expect(decoded).toEqual(expected)
  })

  it("never cloaks permanently-mapped transparent shell layers that black out capture", () => {
    const defaultPlan = buildPlan({})
    const patterns = defaultPlan.layers.map((rule) => rule.pattern)
    for (const forbidden of [
      "omarchy-notifications",
      "omarchy-dock",
      "omarchy-bar",
      "omarchy-bar-mist",
      "omarchy-keyboard-panel",
      "omarchy-keyboard-panel-dismiss",
    ]) {
      expect(
        patterns.some((pattern) => pattern.includes(forbidden)),
        forbidden,
      ).toBe(false)
    }
  })

  it("never lets a hostile pattern name a rule it did not create", () => {
    // Names come from a hash of the pattern: no input can pick one, so none can clash with a user's own rule.
    for (const name of planRuleNames(plan))
      expect(name).toMatch(/^obs-stream-(layer|class|title)-[0-9a-f]{12}$|^obs-stream-tag$/)
  })

  it("turns the same rules off again by name alone", () => {
    const off = disableChunk(planRuleNames(plan)).split("\n")
    expect(off).toHaveLength(ruleCount(plan))
    const names = off.map((line) => {
      const read = readLua(line)
      expect(
        allowedOn(read.skeleton) ||
          /^hl\.(layer_rule|window_rule)\(\{ name = S, enabled = false \}\)$/.test(read.skeleton),
      ).toBe(true)
      return read.strings
    })
    expect(names).toEqual(planRuleNames(plan).map((name) => [name]))
  })

  it("drops empty and oversized patterns instead of sending them", () => {
    const small = buildPlan({ extraWindowClasses: ["", "   ", "x".repeat(257), "ok"] })
    const patterns = small.windows.map((rule) => rule.source)
    expect(patterns).toContain("^(?:ok)$")
    expect(patterns.some((source) => source.includes("xxxxxxxx"))).toBe(false)
    expect(patterns).not.toContain("^(?:)$")
  })
})

describe("hostile privacy config through the engine", () => {
  live("reaches Hyprland as rules and nothing else", () =>
    Effect.gen(function* () {
      const privacy = {
        extraLayers: [...HOSTILE],
        extraWindowClasses: [...HOSTILE],
        extraWindowTitles: [...HOSTILE],
      }
      const env = yield* makeEnv({ privacy })
      const engine = yield* startConnected(env)
      const reply = yield* engine.call({ cmd: "set_stream_mode", mode: "manual" })
      expect(reply.ok).toBe(true)
      const expected = buildPlan(privacy)
      yield* engine.until(
        "all rules loaded",
        () =>
          env.desktop.rules.size === ruleCount(expected) &&
          engine.state().cloakedRuleCount === ruleCount(expected),
      )
      // The fake desktop refuses any chunk the strict reader cannot parse, so reaching here means every line was valid.
      expect(env.desktop.evals.length).toBeGreaterThan(0)
      for (const chunk of env.desktop.evals) {
        for (const line of chunk.split("\n")) expect(allowedOn(readLua(line).skeleton)).toBe(true)
      }
      expect(engine.state().cloakedRuleCount).toBe(ruleCount(expected))
      yield* engine.call({ cmd: "set_stream_mode", mode: "off" })
      yield* engine.until("all rules removed", () => env.desktop.rules.size === 0)
    }),
  )
})
