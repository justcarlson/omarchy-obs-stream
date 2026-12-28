#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"

const SpecLockSchema = Schema.Struct({
  safety: Schema.NonEmptyArray(Schema.Struct({ config: Schema.String, min_states: Schema.Finite })),
  liveness: Schema.NonEmptyArray(Schema.Struct({ config: Schema.String })),
  weaker: Schema.NonEmptyArray(Schema.Struct({ config: Schema.String, expected_invariant: Schema.String })),
  flips: Schema.NonEmptyArray(
    Schema.Struct({ name: Schema.String, invariant: Schema.String, spec: Schema.String }),
  ),
})
const decodeSpecLock = Schema.decodeUnknownSync(Schema.fromJsonString(SpecLockSchema))

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..")
const TLA_CLI = join(ROOT, "node_modules", "tla-ts", "dist", "cli.js")
const SPEC_PATH = join(ROOT, "spec", "ObsBridgeTimer.tla")
const REPORT_PATH = process.argv[2] ?? join(ROOT, ".proof", "spec-report.json")
const TIMEOUT_MS = 60_000

interface TlaRun {
  readonly status: "checked" | "counterexample" | "not-checked"
  readonly distinctStates: number
  readonly queueEmpty: boolean
  readonly violatedInvariant: string | undefined
  readonly traceLen: number
  readonly reason: string | undefined
}

const parseTlaOutput = (output: string, exitCode: number | null, timedOut: boolean): TlaRun => {
  if (timedOut) {
    return {
      status: "not-checked",
      distinctStates: 0,
      queueEmpty: false,
      violatedInvariant: undefined,
      traceLen: 0,
      reason: "tla-ts timed out",
    }
  }
  const distinctMatch = /([0-9,]+)\s+distinct states found/.exec(output)
  const distinctStates = distinctMatch?.[1] ? Number(distinctMatch[1].replaceAll(",", "")) : 0
  const queueEmptyMatch = /([0-9,]+)\s+states left on queue/.exec(output)
  const queueLeft = queueEmptyMatch?.[1] ? Number(queueEmptyMatch[1].replaceAll(",", "")) : -1
  const queueEmpty = queueLeft === 0

  const invMatch = /Invariant\s+([A-Za-z0-9_]+)\s+is violated/.exec(output)
  const propMatch = /Temporal properties were violated/.exec(output)
  const traceStates = output.match(/^State\s+[0-9]+:/gm) ?? []
  const traceLen = traceStates.length

  if (invMatch?.[1]) {
    return {
      status: "counterexample",
      distinctStates,
      queueEmpty,
      violatedInvariant: invMatch[1],
      traceLen,
      reason: undefined,
    }
  }
  if (propMatch) {
    return {
      status: "counterexample",
      distinctStates,
      queueEmpty,
      violatedInvariant: "TemporalProperty",
      traceLen,
      reason: undefined,
    }
  }
  if (exitCode === 0 && queueEmpty && distinctStates >= 1 && /No error has been found/i.test(output)) {
    return {
      status: "checked",
      distinctStates,
      queueEmpty,
      violatedInvariant: undefined,
      traceLen: 0,
      reason: undefined,
    }
  }
  return {
    status: "not-checked",
    distinctStates,
    queueEmpty,
    violatedInvariant: undefined,
    traceLen,
    reason: `exit=${String(exitCode)} queueLeft=${String(queueLeft)} distinct=${String(distinctStates)}`,
  }
}

const runTla = (specFile: string, cfgFile: string): TlaRun => {
  const metadir = mkdtempSync(join(tmpdir(), "tla-ts-meta-"))
  const proc = spawnSync(
    process.execPath,
    [
      TLA_CLI,
      "-deadlock",
      "-noGenerateSpecTE",
      "-workers",
      "1",
      "-metadir",
      metadir,
      "-config",
      cfgFile,
      specFile,
    ],
    { encoding: "utf8", timeout: TIMEOUT_MS, cwd: ROOT },
  )
  rmSync(metadir, { recursive: true, force: true })
  const output = `${proc.stdout}\n${proc.stderr}`
  const timedOut = proc.error?.message.includes("ETIMEDOUT") ?? false
  return parseTlaOutput(output, proc.status, timedOut)
}

const countOccurrences = (text: string, needle: string): number => {
  let count = 0
  let index = 0
  while (index < text.length) {
    const found = text.indexOf(needle, index)
    if (found < 0) break
    count += 1
    index = found + needle.length
  }
  return count
}

const lock = decodeSpecLock(readFileSync(join(ROOT, "spec-lock.json"), "utf8"))

const safetyResults = lock.safety.map((entry) => {
  const res = runTla(SPEC_PATH, join(ROOT, entry.config))
  return {
    config: entry.config,
    status: res.status,
    distinct_states: res.distinctStates,
    min_states: entry.min_states,
    queue_empty: res.queueEmpty,
    ...(res.violatedInvariant ? { violated_invariant: res.violatedInvariant } : {}),
    ...(res.reason ? { reason: res.reason } : {}),
  }
})

const livenessResults = lock.liveness.map((entry) => {
  const res = runTla(SPEC_PATH, join(ROOT, entry.config))
  return {
    config: entry.config,
    status: res.status,
    distinct_states: res.distinctStates,
    queue_empty: res.queueEmpty,
    ...(res.violatedInvariant ? { violated_invariant: res.violatedInvariant } : {}),
    ...(res.reason ? { reason: res.reason } : {}),
  }
})

const weakerResults = lock.weaker.map((entry) => {
  const res = runTla(SPEC_PATH, join(ROOT, entry.config))
  return {
    config: entry.config,
    status: res.status,
    expected_invariant: entry.expected_invariant,
    ...(res.violatedInvariant ? { violated_invariant: res.violatedInvariant } : {}),
    trace_len: res.traceLen,
    ...(res.reason ? { reason: res.reason } : {}),
  }
})

interface FlipSpec {
  readonly name: string
  readonly invariant: string
  readonly find: string
  readonly replace: string
}

const FLIPS: ReadonlyArray<FlipSpec> = [
  {
    name: "no-resend-guard",
    invariant: "NoAutoToggleResend",
    find: "  /\\ FALSE\n  /\\ toggleSent < 2",
    replace: "  /\\ toggleSent < 2",
  },
  {
    name: "sync-toggle-guard",
    invariant: "KnownMatchesObsWhenSynced",
    find: "  /\\ localToggle' = BoolStr(obsToggle)",
    replace: "  /\\ localToggle' = localToggle",
  },
  {
    name: "stale-timer-guard",
    invariant: "NoStaleTimerHide",
    find: "  /\\ staleTimerQueued = activeGen",
    replace: "  /\\ staleTimerQueued <= activeGen",
  },
  {
    name: "clear-before-hide-guard",
    invariant: "OwedIsFindable",
    find: "  /\\ pendingHideGen' = IF ClearBeforeHide THEN 0 ELSE pendingHideGen",
    replace: "  /\\ pendingHideGen' = 0",
  },
]

const FLIPS_BY_NAME = new Map<string, FlipSpec>(FLIPS.map((flip) => [flip.name, flip]))
const seenFlipNames = new Set<string>()
const flipResults = lock.flips.map((entry) => {
  const duplicate = seenFlipNames.has(entry.name)
  seenFlipNames.add(entry.name)
  if (duplicate) {
    return {
      name: entry.name,
      status: "not-checked" as const,
      expected_invariant: entry.invariant,
      guard_occurrences: 0,
      trace_len: 0,
      reason: `Duplicate flip entry in spec-lock.json: ${entry.name}`,
    }
  }
  const flip = FLIPS_BY_NAME.get(entry.name)
  if (flip === undefined) {
    return {
      name: entry.name,
      status: "not-checked" as const,
      expected_invariant: entry.invariant,
      guard_occurrences: 0,
      trace_len: 0,
      reason: `Unknown flip in spec-lock.json: ${entry.name}`,
    }
  }
  if (flip.invariant !== entry.invariant) {
    return {
      name: entry.name,
      status: "not-checked" as const,
      expected_invariant: entry.invariant,
      guard_occurrences: 0,
      trace_len: 0,
      reason: `Invariant mismatch for ${entry.name}: lock=${entry.invariant}, expected=${flip.invariant}`,
    }
  }
  const specSource = readFileSync(join(ROOT, entry.spec), "utf8")
  const occurrences = countOccurrences(specSource, flip.find)
  if (occurrences !== 1) {
    return {
      name: entry.name,
      status: "not-checked" as const,
      expected_invariant: entry.invariant,
      guard_occurrences: occurrences,
      trace_len: 0,
      reason: `Expected guard occurrence 1, got ${String(occurrences)}`,
    }
  }
  const tmpDir = mkdtempSync(join(tmpdir(), `tla-flip-${entry.name}-`))
  const tmpSpec = join(tmpDir, "ObsBridgeTimer.tla")
  const tmpCfg = join(tmpDir, "flip.cfg")
  writeFileSync(tmpSpec, specSource.replace(flip.find, flip.replace))
  writeFileSync(
    tmpCfg,
    [
      "SPECIFICATION Spec",
      "CONSTANTS",
      "  MaxDrops = 1",
      "  MaxTriggers = 2",
      "  MaxHideFails = 1",
      "  ClearBeforeHide = FALSE",
      "CHECK_DEADLOCK FALSE",
      "INVARIANTS",
      `  ${entry.invariant}`,
      "",
    ].join("\n"),
  )
  const res = runTla(tmpSpec, tmpCfg)
  rmSync(tmpDir, { recursive: true, force: true })
  return {
    name: entry.name,
    status: res.status,
    expected_invariant: entry.invariant,
    ...(res.violatedInvariant ? { violated_invariant: res.violatedInvariant } : {}),
    guard_occurrences: occurrences,
    trace_len: res.traceLen,
    ...(res.reason ? { reason: res.reason } : {}),
  }
})

const report = {
  safety: safetyResults,
  liveness: livenessResults,
  weaker: weakerResults,
  flips: flipResults,
}

mkdirSync(dirname(REPORT_PATH), { recursive: true })
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`)
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)

const ok =
  safetyResults.every(
    (item) =>
      item.status === "checked" &&
      item.queue_empty &&
      item.min_states >= 1 &&
      item.distinct_states >= item.min_states,
  ) &&
  livenessResults.every((item) => item.status === "checked" && item.queue_empty) &&
  weakerResults.every(
    (item) =>
      item.status === "counterexample" &&
      item.violated_invariant === item.expected_invariant &&
      item.trace_len >= 1,
  ) &&
  flipResults.length === FLIPS.length &&
  flipResults.every(
    (item) =>
      item.status === "counterexample" &&
      item.violated_invariant === item.expected_invariant &&
      item.guard_occurrences === 1 &&
      item.trace_len >= 1,
  )

if (!ok) {
  process.exitCode = 1
}
