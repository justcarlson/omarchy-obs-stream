#!/usr/bin/env node
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { rolldown } from "rolldown"

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..")
const ENTRY = join(ROOT, "engine", "src", "obs-bridge.mts")
const OUT_FILE = join(ROOT, "bin", "obs-bridge.mjs")
const CHECK_ONLY = process.argv.includes("--check")
const SHEBANG = "#!/usr/bin/env node\n"

const normalizeShebang = (code: string): string => {
  let body = code
  while (body.startsWith("#!")) {
    const newline = body.indexOf("\n")
    body = newline === -1 ? "" : body.slice(newline + 1)
  }
  return `${SHEBANG}${body}`
}

const buildBundle = async (targetFile: string): Promise<string> => {
  // `treeshake: false` avoids a rolldown@1.0.0-rc.15 bug that drops effect's Semaphore initializer.
  const build = await rolldown({ input: ENTRY, platform: "node", treeshake: false })
  await build.write({ file: targetFile, format: "esm", codeSplitting: false, minify: true })
  await build.close()
  const raw = await readFile(targetFile, "utf8")
  const normalized = normalizeShebang(raw)
  if (normalized !== raw) await writeFile(targetFile, normalized, "utf8")
  await chmod(targetFile, 0o755)
  return normalized
}

if (CHECK_ONLY) {
  const scratchDir = join(tmpdir(), `obs-bridge-check-${process.pid}-${Date.now()}`)
  await mkdir(scratchDir, { recursive: true })
  const candidateFile = join(scratchDir, "obs-bridge.mjs")
  const candidate = await buildBundle(candidateFile)
  await rm(scratchDir, { recursive: true, force: true })
  const committed = await readFile(OUT_FILE, "utf8")
  if (committed !== candidate) {
    process.stderr.write("bin/obs-bridge.mjs is out of date. Run `pnpm run build`.\n")
    process.exitCode = 1
  } else {
    process.stdout.write("bin/obs-bridge.mjs is up to date.\n")
  }
} else {
  await mkdir(dirname(OUT_FILE), { recursive: true })
  const output = await buildBundle(OUT_FILE)
  process.stdout.write(`Built bin/obs-bridge.mjs (${String(Buffer.byteLength(output, "utf8"))} bytes)\n`)
}
