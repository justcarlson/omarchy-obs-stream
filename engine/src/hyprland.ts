import { createHash } from "node:crypto"
import { Context, Effect, Layer, Option, Result, Schema } from "effect"
import type { PrivacyConfig, RecoverySnapshot } from "./protocol.ts"
import { RecoveryStore } from "./recovery.ts"
import { Shell } from "./shell.ts"
import { escapeRegex } from "./text.ts"

export class HyprlandError extends Schema.TaggedError<HyprlandError, { readonly brand: unique symbol }>()(
  "HyprlandError",
  { message: Schema.String },
) {}

// --- Defaults ---------------------------------------------------------------

const DEFAULT_OVERLAY_LAYERS = [
  // Only ephemeral secret-bearing overlays that are unmapped while closed.
  // Permanently-mapped transparent surfaces (omarchy-notifications, omarchy-dock,
  // omarchy-bar, omarchy-keyboard-panel-dismiss) must never get no_screen_share
  // because Hyprland paints their entire bounding box solid black on capture.
  "omarchy-clipboard",
  "omarchy-polkit",
  "omarchy-fingerprint",
  "omarchy-network-qr",
  "omarchy-reminders",
  "omacast",
]

const DEFAULT_WINDOW_CLASSES = [
  "1Password",
  "Bitwarden",
  "KeePassXC",
  "Slack",
  "discord",
  "Signal",
  "TelegramDesktop",
  "thunderbird",
]

/** Regexes (RE2 syntax, case-insensitive) matched against live window titles. */
const DEFAULT_WINDOW_TITLES = [
  "Gmail",
  "Proton Mail",
  "Fastmail",
  "1Password",
  "Bitwarden",
  "Infisical",
  "Vault",
  "API Keys",
  "Access Tokens",
  "Billing",
  "(^|[\\s/\\\\])\\.env(\\b|$)",
  "secrets?\\.(json|ya?ml|toml)",
]

export const TAG_NAME = "stream-private"
const TAG_RULE_NAME = "obs-stream-tag"
const LAYER_PREFIX = "obs-stream-layer-"
const MAX_PATTERN_LENGTH = 256

// --- Plan -------------------------------------------------------------------

export interface LayerRule {
  readonly name: string
  /** RE2 pattern matched against the layer namespace. */
  readonly pattern: string
}

export interface WindowRule {
  readonly name: string
  readonly kind: "class" | "title" | "tag"
  /** Regex source. `class` and `title` rules match case-insensitively. */
  readonly source: string
}

export interface CloakPlan {
  readonly layers: ReadonlyArray<LayerRule>
  readonly windows: ReadonlyArray<WindowRule>
  readonly barCloaked: boolean
}

const shortHash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12)

const usable = (values: ReadonlyArray<string> | undefined): ReadonlyArray<string> =>
  (values ?? []).filter((value) => value.trim() !== "" && value.length <= MAX_PATTERN_LENGTH)

const uniqueByName = <T extends { readonly name: string }>(rules: ReadonlyArray<T>): ReadonlyArray<T> => [
  ...new Map(rules.map((rule) => [rule.name, rule])).values(),
]

/**
 * Work out which rules Stream Mode turns on. Pure: the same config always gives
 * the same plan with the same rule names, so a later run can find and undo them.
 */
export const buildPlan = (config: PrivacyConfig): CloakPlan => {
  const barCloaked = config.cloakBar ?? true
  const namespaces = [
    ...(config.disableDefaultLayers === true ? [] : DEFAULT_OVERLAY_LAYERS),
    ...usable(config.extraLayers),
  ]
  const layers = uniqueByName(
    namespaces.map((namespace) => {
      const pattern = `^${escapeRegex(namespace)}$`
      return { name: `${LAYER_PREFIX}${shortHash(pattern)}`, pattern }
    }),
  )

  const defaults = config.disableDefaultWindows === true
  const classSources = [
    ...(defaults ? [] : DEFAULT_WINDOW_CLASSES.map(escapeRegex)),
    ...usable(config.extraWindowClasses),
  ].map((raw) => `^(?:${raw})$`)
  const titleSources = [...(defaults ? [] : DEFAULT_WINDOW_TITLES), ...usable(config.extraWindowTitles)]

  const windows = uniqueByName<WindowRule>([
    ...classSources.map((source) => ({
      name: `obs-stream-class-${shortHash(source)}`,
      kind: "class" as const,
      source,
    })),
    ...titleSources.map((source) => ({
      name: `obs-stream-title-${shortHash(source)}`,
      kind: "title" as const,
      source,
    })),
    { name: TAG_RULE_NAME, kind: "tag" as const, source: TAG_NAME },
  ])

  return { layers, windows, barCloaked }
}

export const ruleCount = (plan: CloakPlan): number => plan.layers.length + plan.windows.length

export const planRuleNames = (plan: CloakPlan): ReadonlyArray<string> => [
  ...plan.layers.map((rule) => rule.name),
  ...plan.windows.map((rule) => rule.name),
]

// --- Lua generation ---------------------------------------------------------

/**
 * Quote a value as a Lua string literal. Backslash, double quote and every
 * control character are escaped, so no input can end the literal or start a
 * new statement.
 */
export const luaString = (value: string): string => {
  let out = '"'
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (char === "\\") out += "\\\\"
    else if (char === '"') out += '\\"'
    else if (code < 0x20 || code === 0x7f) out += `\\${String(code).padStart(3, "0")}`
    else out += char
  }
  return `${out}"`
}

const windowPattern = (rule: WindowRule): string => {
  if (rule.kind === "tag") return rule.source
  // Hyprland 0.57+ matches window titles with RE2 FullMatch, so wrap title
  // regexes with `.*(?:...). *` to match substrings anywhere in the title.
  if (rule.kind === "title") return `(?i).*(?:${rule.source}).*`
  return `(?i)${rule.source}`
}

export const enableChunk = (plan: CloakPlan): string =>
  [
    ...plan.layers.map(
      (rule) =>
        `hl.layer_rule({ name = ${luaString(rule.name)}, match = { namespace = ${luaString(rule.pattern)} }, no_screen_share = true, enabled = true })`,
    ),
    ...plan.windows.map(
      (rule) =>
        `hl.window_rule({ name = ${luaString(rule.name)}, match = { ${rule.kind} = ${luaString(windowPattern(rule))} }, no_screen_share = true, enabled = true })`,
    ),
  ].join("\n")

export const disableChunk = (names: ReadonlyArray<string>): string =>
  names
    .map(
      (name) =>
        `hl.${name.startsWith(LAYER_PREFIX) ? "layer_rule" : "window_rule"}({ name = ${luaString(name)}, enabled = false })`,
    )
    .join("\n")

// --- Window matching (for counts) -------------------------------------------

const Client = Schema.Struct({
  address: Schema.optionalKey(Schema.String),
  class: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
})
type Client = typeof Client.Type
const decodeClients = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Client)))
const decodeClient = Schema.decodeUnknownEffect(Schema.fromJsonString(Client))

const compile = (rule: WindowRule): RegExp | undefined => {
  const compiled = Effect.runSync(Effect.result(Effect.try(() => new RegExp(rule.source, "i"))))
  return Result.isSuccess(compiled) ? compiled.success : undefined
}

const isTagged = (client: Client): boolean => (client.tags ?? []).includes(TAG_NAME)

const matchesPlan = (
  client: Client,
  rules: ReadonlyArray<{ readonly rule: WindowRule; readonly re: RegExp | undefined }>,
) =>
  rules.some(({ rule, re }) => {
    if (re === undefined) return false
    if (rule.kind === "class") return re.test(client.class ?? "")
    if (rule.kind === "title") return re.test(client.title ?? "")
    return false
  })

export interface WindowReport {
  readonly cloakedWindowCount: number
  readonly focusedWindowCloaked: boolean
}

const ADDRESS = /^0x[0-9a-f]+$/i

const failed = (output: string): boolean => /error/i.test(output)

/** Talks to the compositor with `hyprctl`. It never reloads the config. */
export class Hyprland extends Context.Service<
  Hyprland,
  {
    /** Record the rule names, then turn the rules on with one `hyprctl eval`. */
    readonly enable: (plan: CloakPlan) => Effect.Effect<void, HyprlandError>
    /** Turn off the rules in `plan` and any rule a crashed run left in the snapshot. */
    readonly disable: (plan: CloakPlan) => Effect.Effect<void, HyprlandError>
    /** Add or remove the ad-hoc privacy tag on the focused window. Returns the new state. */
    readonly toggleFocusedWindow: Effect.Effect<boolean, HyprlandError>
    /** Count windows the rules hide. Never fails: a missing compositor reports zeros. */
    readonly inspect: (plan: CloakPlan, rulesActive: boolean) => Effect.Effect<WindowReport>
  }
>()("omarchy-obs-stream/Hyprland") {
  static readonly layer = Layer.effect(
    Hyprland,
    Effect.gen(function* () {
      const shell = yield* Shell
      const store = yield* RecoveryStore

      const hyprctl = (args: ReadonlyArray<string>) =>
        shell.run("hyprctl", args).pipe(
          Effect.mapError((failure) => new HyprlandError({ message: failure.message })),
          Effect.flatMap((result) =>
            result.exitCode === 0 && !failed(result.stdout)
              ? Effect.succeed(result.stdout)
              : Effect.fail(
                  new HyprlandError({
                    message: `hyprctl ${args[0] ?? ""} failed (${result.exitCode})`,
                  }),
                ),
          ),
        )

      const persist = (change: (snapshot: RecoverySnapshot) => RecoverySnapshot) =>
        store
          .modify(change)
          .pipe(Effect.mapError((failure) => new HyprlandError({ message: failure.message })))

      const enable = (plan: CloakPlan) =>
        Effect.gen(function* () {
          const names = planRuleNames(plan)
          // Write the names first: a crash after this point can still undo the rules.
          yield* persist((s) => ({ ...s, cloakRules: [...new Set([...(s.cloakRules ?? []), ...names])] }))
          yield* hyprctl(["eval", enableChunk(plan)])
        })

      const disable = (plan: CloakPlan) =>
        Effect.gen(function* () {
          const loaded = yield* store.load
          const remembered = Option.match(loaded, {
            onNone: () => [] as ReadonlyArray<string>,
            onSome: (s) => s.cloakRules ?? [],
          })
          const names = [...new Set([...remembered, ...planRuleNames(plan)])]
          if (names.length === 0) return
          yield* hyprctl(["eval", disableChunk(names)])
          yield* persist((s) => {
            const { cloakRules: _done, ...rest } = s
            return rest
          })
        })

      const toggleFocusedWindow = Effect.gen(function* () {
        const raw = yield* hyprctl(["activewindow", "-j"])
        const client = yield* decodeClient(raw).pipe(
          Effect.mapError(() => new HyprlandError({ message: "No focused window" })),
        )
        const address = client.address
        if (address === undefined || !ADDRESS.test(address)) {
          return yield* new HyprlandError({ message: "No focused window" })
        }
        const next = !isTagged(client)
        const tagLine = `hl.dispatch(hl.dsp.window.tag({ tag = ${luaString(`${next ? "+" : "-"}${TAG_NAME}`)}, window = ${luaString(`address:${address}`)} }))`
        if (next) {
          // Ensure the tag-matching rule is active even if Stream Mode itself is off,
          // so an ad-hoc cloaked window is genuinely hidden from capture right away.
          yield* persist((s) => ({
            ...s,
            cloakRules: [...new Set([...(s.cloakRules ?? []), TAG_RULE_NAME])],
          }))
          const ruleLine = `hl.window_rule({ name = ${luaString(TAG_RULE_NAME)}, match = { tag = ${luaString(TAG_NAME)} }, no_screen_share = true, enabled = true })`
          yield* hyprctl(["eval", `${ruleLine}\n${tagLine}`])
        } else {
          yield* hyprctl(["eval", tagLine])
        }
        return next
      })

      const inspect = (plan: CloakPlan, rulesActive: boolean) =>
        Effect.gen(function* () {
          const clients = yield* hyprctl(["clients", "-j"]).pipe(Effect.flatMap(decodeClients))
          const active = yield* hyprctl(["activewindow", "-j"]).pipe(
            Effect.flatMap(decodeClient),
            Effect.option,
          )
          const rules = plan.windows.map((rule) => ({ rule, re: compile(rule) }))
          const cloaked = (client: Client) => isTagged(client) || (rulesActive && matchesPlan(client, rules))
          return {
            cloakedWindowCount: clients.filter(cloaked).length,
            focusedWindowCloaked: Option.isSome(active) && cloaked(active.value),
          }
        }).pipe(
          Effect.orElseSucceed((): WindowReport => ({ cloakedWindowCount: 0, focusedWindowCloaked: false })),
        )

      return Hyprland.of({ enable, disable, toggleFocusedWindow, inspect })
    }),
  )
}
