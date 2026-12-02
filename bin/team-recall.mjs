#!/usr/bin/env node
/**
 * team-recall.mjs — worker 干活途中主动查团队记忆（工具版）
 *
 * 与派单时的「装备式召回」共用 plugins/team-kit/src/recall.mjs 的 buildRecallBlock，
 * 只是把预算放宽到 3 张 / 1500 字（--limit 可到 10），超时仍 2 秒。
 *
 * 与 T10 派单版的有意差异：worker 主动查询必须有反馈。
 *   - 正常无命中：stdout「（无相关记忆）」，退出码 0；
 *   - 查询失败（记忆库不存在/不可读、超时、参数错误）：stderr 一行「查询失败：<原因>」，非零退出码。
 *
 * 红线：只读、inbox/（含 drafts）永不进、零 LLM。
 *
 * 用法:
 *   team-recall "端口 进程" --project demo-backend
 *   team-recall "重启 服务" --bot team/fullstack --limit 8
 *   node bin/team-recall.mjs "关键词" --project demo-backend
 *
 * 记忆库位置优先级同派单：
 *   TEAM_MEMORY_DIR > hub .opencode/opencode.json 的 options.memory.dir。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildRecallBlock, RECALL_TOOL_LIMITS } from "../plugins/team-kit/src/recall.mjs"

const SELF = fileURLToPath(import.meta.url)
const HUB_DIR = resolve(dirname(SELF), "..")

const HELP = `用法: team-recall <关键词> [选项]

  <关键词>          必填；空格分隔的多个词按同一段文本召回（用引号包住）
选项:
  --project <名>    目标项目名（用于装备表匹配与项目活页加权）
  --bot <名>        目标 bot / 团队头名（用于装备表匹配）
  --limit <N>       返回卡片上限，默认 3，最大 10
  -h, --help        显示本帮助

输出: 与派单【记忆提醒】同款（一行摘要 — 来源路径）；
      无命中输出「（无相关记忆）」退出 0；
      查询失败在 stderr 输出「查询失败：<原因>」并非零退出。

记忆库位置: TEAM_MEMORY_DIR > hub .opencode/opencode.json 的 options.memory.dir。`

function fail(message, code = 1) {
  console.error(`查询失败：${message}`)
  process.exit(code)
}

/** 去掉 JSONC 的注释与尾逗号；只在字符串外生效。与 team-dispatch 的读取口径一致。 */
function stripJsonc(text) {
  let out = ""
  let i = 0
  let inString = false
  let escaped = false
  let inLine = false
  let inBlock = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === "\n") {
        inLine = false
        out += ch
      }
      i += 1
      continue
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      inLine = true
      i += 2
      continue
    }
    if (ch === "/" && next === "*") {
      inBlock = true
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out.replace(/,\s*([}\]])/g, "$1")
}

function readJsonc(path) {
  try {
    return { ok: true, value: JSON.parse(stripJsonc(readFileSync(path, "utf8"))) }
  } catch {
    return { ok: false, value: null }
  }
}

/** 与 bin/team-dispatch.mjs 相同的解析顺序；只读配置，不执行任何东西。 */
function readMemoryDir() {
  const envDir = String(process.env.TEAM_MEMORY_DIR || "").trim()
  if (envDir) return isAbsolute(envDir) ? envDir : resolve(HUB_DIR, envDir)
  const candidates = [
    join(HUB_DIR, ".opencode", "opencode.json"),
    join(HUB_DIR, ".opencode", "opencode.jsonc"),
    join(HUB_DIR, "opencode.json"),
  ]
  for (const path of candidates) {
    if (!existsSync(path)) continue
    const r = readJsonc(path)
    if (!r.ok) continue
    const mem = r.value?.options?.memory
    if (mem && typeof mem.dir === "string" && mem.dir.trim()) {
      const dir = mem.dir.trim()
      return isAbsolute(dir) ? dir : resolve(HUB_DIR, dir)
    }
  }
  return ""
}

function parseArgs(argv) {
  const words = []
  const opts = { project: "", bot: "", limit: RECALL_TOOL_LIMITS.maxCards, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "-h" || arg === "--help") {
      opts.help = true
      continue
    }
    if (arg === "--project" || arg === "--bot" || arg === "--limit") {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith("--")) fail(`${arg} 缺少取值`, 2)
      i += 1
      if (arg === "--project") opts.project = value.trim()
      else if (arg === "--bot") opts.bot = value.trim()
      else {
        const n = Number(value)
        if (!Number.isInteger(n) || n < 1 || n > 10) fail(`--limit 需为 1-10 的整数，收到 ${value}`, 2)
        opts.limit = n
      }
      continue
    }
    if (arg.startsWith("--")) fail(`不认识的选项 ${arg}`, 2)
    words.push(arg)
  }
  opts.keyword = words.join(" ").trim()
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    return
  }
  if (!opts.keyword) fail("缺少关键词（例：team-recall \"端口 进程\" --project demo-backend）", 2)

  const memDir = readMemoryDir()
  if (!memDir) fail("未配置团队记忆库（TEAM_MEMORY_DIR 或 hub .opencode/opencode.json 的 options.memory.dir）", 3)
  let isDir = false
  try {
    isDir = statSync(memDir).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) fail(`记忆库不存在或不可读：${memDir}`, 3)
  try {
    readdirSync(memDir)
  } catch (e) {
    fail(`记忆库不可读：${memDir}（${e?.code || e?.message || e}）`, 3)
  }

  let result
  try {
    result = buildRecallBlock(memDir, {
      text: opts.keyword,
      project: opts.project,
      bot: opts.bot,
      maxCards: opts.limit,
      maxChars: RECALL_TOOL_LIMITS.maxChars,
      timeoutMs: RECALL_TOOL_LIMITS.timeoutMs,
      judge: "off",
    })
  } catch (e) {
    fail(String(e?.message || e), 1)
  }

  if (result.degraded.some((d) => String(d).startsWith("timeout:"))) {
    fail(`召回超时（${RECALL_TOOL_LIMITS.timeoutMs}ms）`, 5)
  }
  if (!result.markdown) {
    console.log("（无相关记忆）")
    return
  }
  console.log(result.markdown)
}

main()
