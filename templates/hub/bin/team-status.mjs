#!/usr/bin/env node
/**
 * team-status.mjs — 只读汇总：派发运行记录（runs.jsonl + 旧 status.json）。
 *
 * 用法:
 *   node bin/team-status.mjs [--limit 20] [--target <项目|团队>] [--json]
 *
 * 数据来源：
 *   1) team/dispatch-out/runs.jsonl —— 新记录（CLI 与插件都写这里），优先
 *   2) $TEAM_DISPATCH_LOG_DIR 或系统临时目录 opencode/dispatch/*.status.json —— 旧数据
 * 合并规则：按 sessionID 去重，runs.jsonl 优先；按时间倒序。
 *
 * 只读：不写、不删、不改任何文件；没有记录时打印提示并以 0 退出。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { loadKitModule } from "./kit-root.mjs"

const SELF = fileURLToPath(import.meta.url)
const HUB_DIR = resolve(dirname(SELF), "..")
const { runsPath } = await loadKitModule(HUB_DIR, "src/runs.mjs")
const LEGACY_DIR = process.env.TEAM_DISPATCH_LOG_DIR || join(tmpdir(), "opencode", "dispatch")

const HELP = `用法: node bin/team-status.mjs [选项]

  --limit <n>        只显示最近 n 条（默认 20）
  --target <名称>    只看某个项目/团队
  --json             输出 JSON 数组（脚本消费）
  -h, --help         显示本帮助

数据来自 team/dispatch-out/runs.jsonl，并兼容旧的 status.json。只读。`

function fail(msg) {
  console.error(`team-status: ${msg}`)
  process.exit(1)
}

function parseArgs(argv) {
  const opts = { limit: 20, target: "", json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "-h" || a === "--help") {
      console.log(HELP)
      process.exit(0)
    } else if (a === "--limit") {
      const v = argv[i + 1]
      if (!v || v.startsWith("-")) fail("--limit 缺少参数")
      opts.limit = Number(v)
      i += 1
    } else if (a === "--target") {
      const v = argv[i + 1]
      if (!v || v.startsWith("-")) fail("--target 缺少参数")
      opts.target = v
      i += 1
    } else if (a === "--json") {
      opts.json = true
    } else {
      fail(`未知参数：${a}（--help 查看用法）`)
    }
  }
  if (!Number.isFinite(opts.limit) || opts.limit <= 0) fail("--limit 需要正整数")
  return opts
}

function readRuns(hubDir) {
  const file = runsPath(hubDir)
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // 坏行跳过：记录是 best-effort 追加的
    }
  }
  return out
}

function readLegacy() {
  if (!existsSync(LEGACY_DIR)) return []
  const out = []
  for (const name of readdirSync(LEGACY_DIR)) {
    if (!name.endsWith(".status.json")) continue
    const file = join(LEGACY_DIR, name)
    let status
    try {
      status = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }
    if (!status || !status.state) continue
    const endedAt = status.endedAt || ""
    const startedAt = status.startedAt || ""
    const elapsedMs =
      endedAt && startedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : 0
    let ts = endedAt || startedAt
    if (!ts) {
      try {
        ts = new Date(statSync(file).mtimeMs).toISOString()
      } catch {
        ts = ""
      }
    }
    out.push({
      ts,
      mode: status.mode || "",
      target: status.project || "",
      agent: status.agent || "",
      model: status.model || "",
      modelSource: status.modelSource || "",
      sessionID: status.sessionID || null,
      state: status.state,
      elapsedMs,
      queuedMs: 0,
      timeoutMs: status.timeoutSec ? status.timeoutSec * 1000 : 0,
      error: status.error || null,
      outputPath: null,
      log: status.log || "",
      legacy: true,
    })
  }
  return out
}

function keyOf(rec) {
  return rec?.sessionID || `${rec?.ts || ""}|${rec?.target || ""}|${rec?.state || ""}`
}

function mergeRecords() {
  const legacy = readLegacy()
  const runs = readRuns(HUB_DIR)
  const merged = new Map()
  for (const rec of legacy) merged.set(keyOf(rec), rec)
  for (const rec of runs) merged.set(keyOf(rec), rec) // runs.jsonl 优先
  const records = [...merged.values()]
    .filter((r) => r && r.ts)
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
  return { records, legacyCount: legacy.length, runsCount: runs.length }
}

function fmtDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return "-"
  return `${(n / 1000).toFixed(1)}s`
}

function fmtTime(ts) {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts || "-")
  const p = (v) => String(v).padStart(2, "0")
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// 中文按 2 列宽计算，保证表格对齐
function width(text) {
  let w = 0
  for (const ch of String(text ?? "")) {
    const code = ch.codePointAt(0)
    w += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1
  }
  return w
}

function pad(text, len) {
  const s = String(text ?? "")
  return s + " ".repeat(Math.max(0, len - width(s)))
}

function render(records, limit) {
  const rows = records.slice(0, limit)
  const header = ["时间", "目标", "状态", "耗时", "排队", "sessionID", "错误/产物"]
  const body = rows.map((r) => [
    fmtTime(r.ts),
    r.target || "-",
    r.state || "-",
    fmtDuration(r.elapsedMs),
    fmtDuration(r.queuedMs),
    r.sessionID || "-",
    r.error || r.outputPath || r.log || "-",
  ])
  const cols = header.map((h, i) => Math.max(width(h), ...body.map((row) => width(row[i]))))
  const line = (cells) => cells.map((c, i) => pad(c, cols[i])).join("  ")
  console.log(line(header))
  console.log(cols.map((c) => "-".repeat(c)).join("  "))
  for (const row of body) console.log(line(row))
}

const opts = parseArgs(process.argv.slice(2))
const merged = mergeRecords()
let records = merged.records
if (opts.target) records = records.filter((r) => r.target === opts.target)

if (opts.json) {
  console.log(JSON.stringify(records.slice(0, opts.limit), null, 2))
} else if (!records.length) {
  console.log("暂无派发记录")
} else {
  render(records, opts.limit)
  const suffix = opts.target ? `（目标=${opts.target}）` : ""
  const sources = [
    merged.runsCount ? `runs.jsonl ${merged.runsCount} 条` : "",
    merged.legacyCount ? `status.json ${merged.legacyCount} 条` : "",
  ].filter(Boolean)
  console.log(
    `\n共 ${Math.min(records.length, opts.limit)} 条${suffix}；来源：${sources.join(" + ") || "无"}`,
  )
}
