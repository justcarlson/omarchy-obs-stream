/** Small text helpers shared by the OBS client and the wire protocol. */

export const MAX_STR_LEN = 160

const printable = (value: unknown): string => {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value)
  return typeof value === "object" && value !== null ? JSON.stringify(value) : ""
}

/** Replace control characters with spaces, trim, and truncate. */
export const cleanStr = (value: unknown, limit: number = MAX_STR_LEN): string => {
  if (value === null || value === undefined) return ""
  let out = ""
  for (const ch of printable(value)) {
    const code = ch.codePointAt(0) ?? 0
    out += code < 32 || code === 127 ? " " : ch
  }
  return Array.from(out.trim()).slice(0, limit).join("")
}

/** `HH:MM:SS.mmm` becomes `MM:SS`, or `H:MM:SS` when the hour part is non-zero. */
export const compactTimecode = (value: unknown): string => {
  const text = cleanStr(value, 32)
  if (text === "") return "00:00"
  const main = text.split(".")[0] ?? ""
  const parts = main.split(":")
  if (parts.length === 3) {
    const [h, m, s] = parts.map((part) => Number.parseInt(part, 10))
    if (h !== undefined && m !== undefined && s !== undefined && ![h, m, s].some(Number.isNaN)) {
      const mm = String(m).padStart(2, "0")
      const ss = String(s).padStart(2, "0")
      return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
    }
  }
  return main === "" ? "00:00" : main
}

/** A helper scene looks like `[Cam Frame]` and is hidden from the panel. */
export const isHelperScene = (name: string): boolean => name.startsWith("[") && name.endsWith("]")

/** Escape a literal string for use inside an RE2 / JS regular expression. */
export const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")
