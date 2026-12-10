// 用量数据：OpenCode Go 套餐窗口 + 本机 stats。
// 凭据只在本机读取，不回传、不打印；接口失败时返回 available:false，让 GUI/TUI 降级显示。
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export function opencodeDataDir() {
  if (process.env.OPENCODE_DATA_DIR) return process.env.OPENCODE_DATA_DIR
  if (process.env.XDG_DATA_HOME) return join(process.env.XDG_DATA_HOME, "opencode")
  return join(homedir(), ".local", "share", "opencode")
}

/** 读 opencode-go 的 API key：CLI 导出的活动凭据优先，auth.json 兜底。 */
let cachedKey = null
let cachedAt = 0

async function readExportKey() {
  for (const bin of cliCandidates()) {
    const out = await new Promise((resolve) => {
      execFile(
        bin,
        ["auth", "export"],
        { timeout: 15000, windowsHide: true },
        (err, stdout) => resolve(err ? null : String(stdout)),
      )
    })
    if (!out) continue
    try {
      const rows = JSON.parse(out)
      const row = rows.find((x) => x?.integrationID === "opencode-go" && x?.active) ??
        rows.find((x) => x?.integrationID === "opencode-go")
      const key = row?.value?.key
      if (typeof key === "string" && key) return key
    } catch {}
  }
  return null
}

export async function readGoKey() {
  if (process.env.OPENCODE_GO_API_KEY) return process.env.OPENCODE_GO_API_KEY
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY
  if (cachedKey && Date.now() - cachedAt < 5 * 60_000) return cachedKey

  const exported = await readExportKey()
  if (exported) {
    cachedKey = exported
    cachedAt = Date.now()
    return exported
  }

  try {
    const auth = JSON.parse(readFileSync(join(opencodeDataDir(), "auth.json"), "utf8"))
    for (const id of ["opencode-go", "opencode"]) {
      const value = auth?.[id]
      if (typeof value === "string" && value) return value
      if (typeof value?.key === "string" && value.key) return value.key
    }
  } catch {}
  return null
}


function meter(m) {
  return {
    percent: Math.max(0, Math.min(100, Number(m?.percent ?? 0))),
    status: String(m?.status ?? "unknown"),
    resetsAt: typeof m?.resetsAt === "string" ? m.resetsAt : null,
  }
}

/** GET https://opencode.ai/zen/go/v1/usage */
export async function fetchGoUsage() {
  const key = await readGoKey()
  if (!key) {
    return {
      available: false,
      error: "没找到 opencode-go 凭据（~/.local/share/opencode/auth.json 或 OPENCODE_GO_API_KEY）",
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch("https://opencode.ai/zen/go/v1/usage", {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!res.ok) {
      return { available: false, error: `用量接口 HTTP ${res.status}` }
    }
    const json = await res.json()
    const usage = json?.usage ?? json ?? {}
    return {
      available: true,
      provider: "opencode-go",
      rolling: meter(usage.rolling),
      weekly: meter(usage.weekly),
      monthly: meter(usage.monthly),
      fetchedAt: Date.now(),
    }
  } catch (e) {
    return { available: false, error: String(e?.message || e) }
  } finally {
    clearTimeout(timer)
  }
}

function cliCandidates() {
  const list = []
  if (process.env.OPENCODE_BIN) list.push(process.env.OPENCODE_BIN)
  // 服务进程本身通常就是 opencode：直接复用，避免 PATH 里找不到
  if (process.execPath) list.push(process.execPath)
  list.push(join(homedir(), ".opencode", "bin", "opencode"))
  list.push("opencode")
  return [...new Set(list)]
}

function runStats(bin, days) {
  return new Promise((resolve) => {
    execFile(
      bin,
      ["stats", "--json", "--days", String(days)],
      { timeout: 20000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null)
        try {
          resolve(JSON.parse(String(stdout)))
        } catch {
          resolve(null)
        }
      },
    )
  })
}

function pickStats(s) {
  if (!s) return null
  return {
    sessions: Number(s.sessions ?? 0),
    prompts: Number(s.prompts ?? 0),
    steps: Number(s.steps ?? 0),
    tokens: {
      input: Number(s.tokens?.input ?? 0),
      output: Number(s.tokens?.output ?? 0),
      reasoning: Number(s.tokens?.reasoning ?? 0),
      cacheRead: Number(s.tokens?.cache?.read ?? 0),
    },
    cost: Number(s.cost ?? 0),
  }
}

/** 本机 stats：今天 / 最近 7 天 / 最近 30 天。 */
export async function fetchLocalUsage() {
  let bin = null
  let today = null
  for (const candidate of cliCandidates()) {
    const out = await runStats(candidate, 0)
    if (out) {
      bin = candidate
      today = out
      break
    }
  }
  if (!bin) {
    return { error: "无法执行 opencode stats（可用 OPENCODE_BIN 指定 opencode 路径）" }
  }
  const [week, month] = await Promise.all([runStats(bin, 7), runStats(bin, 30)])
  return {
    today: pickStats(today),
    week: pickStats(week),
    month: pickStats(month),
  }
}
