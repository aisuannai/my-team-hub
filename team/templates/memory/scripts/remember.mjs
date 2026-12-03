#!/usr/bin/env node
/**
 * remember.mjs — 派发结果自动记账（零依赖，纯脚本，零 LLM）
 *
 * 两种入口：
 *   --status <status.json 路径>   出口 A（bin/team-dispatch.mjs）用
 *   --task <JSON 字符串>          出口 B（team-kit 插件）用
 *
 * 五件事：读派发结果 → 抓现场证据 → 简单对账 → 落盘 inbox/events → 本地提交。
 * 铁律：全程 try/catch，任何失败只写 private/hook-error.log，永远 exit 0。
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MEM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..")
/** 钩子调用时总会传 --hub；独立调试时用环境变量或当前目录兜底。 */
const DEFAULT_HUB = process.env.TEAM_MEMORY_HUB || process.cwd()
const MAX_RECEIPT_BYTES = 512 * 1024

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith("--")) continue
    const key = a.slice(2)
    const val = argv[i + 1]
    if (val === undefined || (val.startsWith("--") && key !== "task")) {
      out[key] = ""
    } else {
      out[key] = val
      i += 1
    }
  }
  return out
}

function readText(path) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

function clipBytes(text, max = MAX_RECEIPT_BYTES) {
  if (Buffer.byteLength(text, "utf8") <= max) return text
  return Buffer.from(text, "utf8").subarray(0, max).toString("utf8")
}

// —— T16 写时蒸馏：标题/摘要/标签全用规则与关键词，零 LLM ——
// 与 hub 的 plugins/team-kit/src/recall.mjs 保持同一套分词停用词，
// 但本脚本必须能独立拷到别的机器上跑，所以不做跨仓库 import。
const CN_STOP = new Set([
  "一个", "我们", "你们", "他们", "这个", "那个", "这些", "那些", "什么", "怎么",
  "可以", "已经", "现在", "需要", "不要", "不是", "没有", "就是", "还是", "但是",
  "因为", "所以", "如果", "然后", "而且", "或者", "以及", "并且", "同时", "任务",
  "项目", "派单", "简报", "记忆", "提醒", "以下", "来自", "团队", "用前", "核实",
  "注意", "问题", "情况", "进行", "使用", "通过", "相关", "内容", "修改", "修复",
  "实现", "支持", "检查", "确认", "处理", "增加", "新增", "一下", "帮我", "请帮",
  "干活", "工作", "文件", "代码", "功能", "这边", "那边", "时候", "之前", "之后",
  "目前", "继续", "重新", "目标", "说明", "描述", "上面", "下面", "里面", "东西",
])
const MAX_TITLE_CHARS = 60

function charsOf(text) {
  return Array.from(String(text || ""))
}

function clipChars(text, max) {
  const chars = charsOf(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("")
}

function plainLine(line) {
  return String(line || "")
    .trim()
    .replace(/^>+\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.、)]\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .trim()
}

function isReportHeading(line) {
  return (
    !line ||
    /^#/.test(line) ||
    /^【[^】]{1,12}】$/.test(line) ||
    /^(做了什么|修改.*文件|如何验证|遗留问题|结论|摘要|背景|验证方式|改动文件|任务|目标)[:：]?$/.test(line)
  )
}

/** 模板头 / 自动会话名不能当任务标题。 */
function looksLikeTemplateTitle(text) {
  const t = String(text || "").trim()
  if (!t) return true
  return (
    /^【(任务来源|来源|任务编号|任务类型|派单|派单方式|模式|团队|项目|背景|验收|优先级|简报)/.test(t) ||
    /^(任务来源|派单方式|任务编号)\s*[:：]/.test(t) ||
    /^tX-/.test(t) ||
    /^team-.+-\d{13}$/.test(t)
  )
}

/** 从任务包/简报里取自然语言任务句，跳过【任务来源】等模板头。 */
function pickTaskTitle(text, fallback = "") {
  const lines = String(text || "").split(/\r?\n/)
  for (let i = 0; i < lines.length && i < 40; i += 1) {
    let s = String(lines[i] || "").trim()
    if (!s) continue
    if (/^```/.test(s) || /^\|/.test(s) || /^(---+|\*\*\*+)$/.test(s)) continue
    s = s.replace(/^#+\s*/, "").replace(/^>\s*/, "").trim()
    const label = s.match(/^(任务描述|任务内容|任务目标|任务|目标|需求|Task|Goal)\s*[:：]\s*(.+)$/i)
    if (label) {
      const v = label[2].trim()
      if (charsOf(v).length >= 6) return clipChars(v, MAX_TITLE_CHARS)
      continue
    }
    const br = s.match(/^【([^】]{1,20})】\s*(.*)$/)
    if (br) {
      const inside = br[1].trim()
      const rest = br[2].trim()
      if (/^(任务来源|来源|任务编号|任务类型|派单|派单方式|模式|团队|项目|背景|验收|验收标准|优先级|简报|任务包)$/.test(inside)) {
        continue
      }
      if (charsOf(rest).length >= 6) return clipChars(rest, MAX_TITLE_CHARS)
      continue
    }
    if (/^(任务来源|派单方式|任务编号)\s*[:：]/.test(s)) continue
    const clean = plainLine(s)
    if (charsOf(clean).length < 8) continue
    return clipChars(clean, MAX_TITLE_CHARS)
  }
  return clipChars(fallback || "", 40)
}

/** 汇报正文首句：跳过小标题/编号/加粗，取第一句可读内容。 */
function firstSentence(text, max = 200) {
  for (const raw of String(text || "").split(/\r?\n/)) {
    let s = plainLine(raw)
    s = s.replace(/^(做了什么|结论|摘要|背景|修改.{0,8}文件|如何验证|验证方式|遗留问题)[:：,，\s]+/, "").trim()
    if (isReportHeading(s)) continue
    if (charsOf(s).length < 8) continue
    const m = s.match(/^[\s\S]*?[。！？!?](?=\s|$)/)
    return clipChars((m ? m[0] : s).trim(), max)
  }
  return ""
}

/** 去掉汇报里的 tags: 行，避免它混进摘要。 */
function stripTagsLine(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^(?:[-*]\s*)?tags?\s*[:：]/i.test(line.trim()))
    .join("\n")
}

/** worker 汇报里的一行 `tags: a, b, c`（也接受 [a, b] / 列表前缀）。 */
function parseTags(receipt) {
  for (const line of String(receipt || "").split(/\r?\n/)) {
    const m = line.trim().match(/^(?:[-*]\s*)?tags?\s*[:：]\s*(.+)$/i)
    if (!m) continue
    const items = m[1]
      .trim()
      .replace(/^\[(.*)\]$/, "$1")
      .split(/[,，、;；|]/)
      .map((s) => s.trim().replace(/^["'`]|["'`]$/g, ""))
      .filter(Boolean)
    return [...new Set(items)].slice(0, 5)
  }
  return []
}

function bigramsOf(text) {
  const out = new Set()
  for (const run of String(text || "").match(/[\u4e00-\u9fff]+/g) || []) {
    const chars = charsOf(run)
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bg = chars[i] + chars[i + 1]
      if (CN_STOP.has(bg)) continue
      // 兜底标签不要「脚的 / 的版 / 了口」这类虚词碎片。
      if (/^[的了在和与把被是有为对从到将]$/.test(chars[i])) continue
      if (/^[的了着过地得]$/.test(chars[i + 1])) continue
      out.add(bg)
    }
  }
  return out
}

/** 没有 tags 行时兜底：title/summary 共有的中文二字词 + ASCII 关键词 + 项目名。 */
function fallbackTags(title, summary, project) {
  const out = new Set()
  for (const m of String(title || "").matchAll(/[A-Za-z][A-Za-z0-9._\/-]{2,}/g)) {
    out.add(m[0].replace(/[._\/-]+$/, "").toLowerCase())
  }
  const titleBg = bigramsOf(title)
  const summaryBg = bigramsOf(summary)
  const shared = [...titleBg].filter((x) => summaryBg.has(x))
  for (const tag of shared.length ? shared : [...titleBg]) {
    if (out.size >= 5) break
    out.add(tag)
  }
  if (project && out.size < 5) out.add(String(project))
  return [...out].slice(0, 5)
}

function deriveTitle(payload) {
  const given = String(payload.title || "").trim()
  if (given && !looksLikeTemplateTitle(given)) return clipChars(given, MAX_TITLE_CHARS)
  const fromPrompt = pickTaskTitle(payload.prompt || "", "")
  if (fromPrompt) return fromPrompt
  const fromSummary = firstSentence(payload.receipt || "", MAX_TITLE_CHARS)
  if (fromSummary) return fromSummary
  return clipChars(given || payload.project || "task", 40)
}

function deriveSummary(payload) {
  const first = firstSentence(stripTagsLine(payload.receipt || ""), 200)
  if (first) return first
  if (payload.state === "failed" || payload.state === "timeout") {
    const err = String(payload.error || "").replace(/\s+/g, " ").trim()
    return err ? `失败：${clipChars(err, 160)}` : "失败：未提供原因"
  }
  return ""
}

function logError(hub, message) {
  const line = `${new Date().toISOString()} ${message}\n`
  const targets = [
    join(MEM_DIR, "private", "hook-error.log"),
    hub ? join(hub, ".opencode", "hook-error.log") : "",
  ].filter(Boolean)
  for (const target of targets) {
    try {
      mkdirSync(dirname(target), { recursive: true })
      appendFileSync(target, line, "utf8")
      return
    } catch {}
  }
  try {
    appendFileSync(join(tmpdir(), "my-team-memory-hook-error.log"), line, "utf8")
  } catch {}
}

function readMemoryConfig(hub) {
  const file = join(hub, ".opencode", "opencode.json")
  try {
    const raw = readFileSync(file, "utf8")
    const cfg = JSON.parse(raw)
    return cfg?.options?.memory || {}
  } catch {
    return {}
  }
}

/** 从 opencode run --format json 的日志里取最后一段 assistant 文本。 */
function extractReceipt(logText) {
  const texts = []
  for (const line of logText.split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith("{")) continue
    try {
      const evt = JSON.parse(s)
      if (evt?.type === "text" && typeof evt?.part?.text === "string") texts.push(evt.part.text)
    } catch {}
  }
  return texts.length ? texts[texts.length - 1] : ""
}

function normalizeState(raw) {
  const s = String(raw || "").trim().toLowerCase()
  if (["succeeded", "success", "completed", "done"].includes(s)) return "succeeded"
  if (["timeout", "timedout", "timed_out"].includes(s)) return "timeout"
  if (["failed", "failure", "error"].includes(s)) return "failed"
  if (["partial", "cancelled", "canceled", "interrupted", "unknown"].includes(s)) return "partial"
  return "partial"
}

function fromStatus(statusPath, hub) {
  const raw = readText(statusPath)
  if (!raw) throw new Error(`status.json 不可读：${statusPath}`)
  const st = JSON.parse(raw)
  const logText = st.log ? readText(st.log) : ""
  const extracted = logText ? extractReceipt(logText) : ""
  const receipt = clipBytes(extracted || logText)
  // 出口 A 的 status.title 是会话名（tX-…）；真正的任务句在 st.task 指向的任务文件里。
  const taskText = st.task ? readText(st.task) : ""
  return {
    project: String(st.project || "unknown"),
    title: String(st.title || ""),
    prompt: taskText,
    sessionID: String(st.sessionID || ""),
    state: normalizeState(st.state),
    startedAt: String(st.startedAt || ""),
    workdir: String(st.workdir || ""),
    kind: st.mode === "team" ? "team" : "project",
    exitCode: st.exitCode ?? null,
    agent: String(st.agent || ""),
    hub,
    receipt,
    error: String(st.error || ""),
    recall: st.recall && typeof st.recall === "object" ? st.recall : {},
    source: st.sessionID ? `dispatch:${st.sessionID}` : `script:${statusPath}`,
  }
}

function fromTask(json, hub) {
  const t = JSON.parse(json)
  let receipt = String(t.text || "")
  if (t.outputPath && existsSync(t.outputPath)) {
    const full = readText(t.outputPath)
    if (full) receipt = full
  }
  const sessionID = String(t.sessionID || "")
  return {
    project: String(t.project || t.target || "unknown"),
    title: String(t.title || ""),
    prompt: String(t.prompt || t.taskText || ""),
    sessionID,
    state: normalizeState(t.state),
    startedAt: String(t.startedAt || ""),
    workdir: String(t.workdir || ""),
    kind: t.kind === "team" ? "team" : "project",
    exitCode: t.exitCode ?? null,
    agent: String(t.agent || ""),
    hub: t.hub || hub,
    receipt: clipBytes(receipt),
    error: String(t.error || ""),
    recall: t.recall && typeof t.recall === "object" ? t.recall : {},
    source: String(t.source || (sessionID ? `dispatch:${sessionID}` : `script:task:${Date.now()}`)),
  }
}

function git(args, cwd) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
}

function evidenceDir(payload) {
  if (payload.kind === "team") return ""
  const hub = payload.hub || DEFAULT_HUB
  try {
    const reg = JSON.parse(readText(join(hub, "team", "registry.json")))
    const entry = reg?.projects?.[payload.project]
    if (entry?.directory) {
      const dir = /^[A-Za-z]:[\\/]/.test(entry.directory)
        ? entry.directory
        : resolve(hub, entry.directory)
      if (existsSync(join(dir, ".git"))) return dir
    }
  } catch {}
  if (payload.workdir && existsSync(join(payload.workdir, ".git"))) return payload.workdir
  return ""
}

function collectEvidence(payload) {
  const dir = evidenceDir(payload)
  if (!dir) return { dir: "", commits: [], uncommitted: [] }
  const since = payload.startedAt || new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const log = git(["log", `--since=${since}`, "--oneline", "-n", "50"], dir)
  const commits = String(log.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const status = git(["status", "--short"], dir)
  const uncommitted = String(status.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trimEnd())
    .filter(Boolean)
    .slice(0, 50)
  return { dir, commits, uncommitted }
}

function slug(s, fallback) {
  const v = String(s || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return v || fallback
}

function pad(n) {
  return String(n).padStart(2, "0")
}

function makeId(payload, now) {
  const stampText = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}`
  return `${stampText}-${slug(payload.project, "task")}-${randomBytes(2).toString("hex")}`
}

function yamlString(s) {
  return JSON.stringify(String(s))
}

function yamlArray(items) {
  return `[${items.map((s) => JSON.stringify(String(s))).join(", ")}]`
}

function alreadyRecorded(source) {
  const dir = join(MEM_DIR, "events")
  if (!existsSync(dir)) return false
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue
    const head = readText(join(dir, file)).slice(0, 2000)
    const m = head.match(/^source:\s*(.+)$/m)
    if (m && m[1].trim() === source) return true
  }
  return false
}

function writeEventCard(payload, evidence, id, now) {
  const dateText = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  const machine = payload.machine || "local"
  const title = clipChars(payload.title || payload.project, MAX_TITLE_CHARS)
  const summary = payload.summary || clipChars(String(payload.receipt || "").replace(/\s+/g, " ").trim(), 200)
  const truncated = charsOf(String(payload.receipt || "").trim()).length > charsOf(summary).length
  const tags = Array.isArray(payload.tags) ? payload.tags.slice(0, 5) : []
  const body =
    `---\n` +
    `id: ${id}\n` +
    `date: ${dateText}\n` +
    `machine: ${machine}\n` +
    `project: ${slug(payload.project, "unknown")}\n` +
    `task: ${yamlString(title)}\n` +
    `tags: ${yamlArray(tags)}\n` +
    `source: ${payload.source}\n` +
    `type: work_task\n` +
    `state: ${payload.state}\n` +
    `evidence:\n` +
    `  commits: ${yamlArray(evidence.commits)}\n` +
    `  uncommitted: ${yamlArray(evidence.uncommitted)}\n` +
    `leftovers: []\n` +
    `verified: false\n` +
    `---\n` +
    `${summary}\n` +
    (truncated ? `\n> 全文见 inbox/${id}.md\n` : "")
  return body
}

/** 召回统计：一行一张被带上的卡，供面板「被带过 N 次」展示。失败绝不影响记账。 */
function appendRecallStats(payload) {
  try {
    const raw = Array.isArray(payload.recall?.cards) ? payload.recall.cards : []
    const cards = Array.from(
      new Set(
        raw
          .filter((x) => typeof x === "string" && x.trim())
          .map((x) => x.trim().replace(/\\/g, "/")),
      ),
    )
    if (!cards.length) return
    const dir = join(MEM_DIR, "stats")
    mkdirSync(dir, { recursive: true })
    const ts = new Date().toISOString()
    const lines = cards.map((path) =>
      JSON.stringify({
        ts,
        path,
        project: payload.project || "",
        kind: payload.kind || "",
        agent: payload.agent || "",
        state: payload.state || "",
        source: payload.source || "",
      }),
    )
    appendFileSync(join(dir, "recall-hits.jsonl"), lines.join("\n") + "\n", "utf8")
  } catch (e) {
    logError(payload.hub, `recall stats failed：${e?.stack || e}`)
  }
}

function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}

function commitCard(id, payload) {
  const inboxRel = `inbox/${id}.md`
  const eventRel = `events/${id}.md`
  let last = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const add = git(["add", "--", inboxRel, eventRel], MEM_DIR)
    if (add.status !== 0) {
      last = `git add 失败：${String(add.stderr || add.stdout || "").trim()}`
      sleep(200 * (attempt + 1))
      continue
    }
    const msg = `memory: ${id} ${slug(payload.project, "unknown")} ${payload.state}`
    const commit = git(["commit", "-m", msg], MEM_DIR)
    if (commit.status === 0) return { ok: true }
    last = `git commit 失败：${String(commit.stderr || commit.stdout || "").trim()}`
    if (!/index\.lock/i.test(last)) return { ok: false, error: last }
    sleep(200 * (attempt + 1))
  }
  return { ok: false, error: last || "未知原因" }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const hub = args.hub || DEFAULT_HUB
  let payload
  try {
    if (args.status) payload = fromStatus(args.status, hub)
    else if (args.task) payload = fromTask(args.task, hub)
    else throw new Error("缺少 --status 或 --task 参数")

    const cfg = readMemoryConfig(payload.hub || hub)
    payload.machine = String(cfg.machine || "local")

    if (alreadyRecorded(payload.source)) process.exit(0)

    // 顺手记召回统计（与事件卡同源，幂等：同一个 source 已落账就不再重复计数）
    appendRecallStats(payload)

    const evidence = collectEvidence(payload)
    if (
      payload.state === "succeeded" &&
      payload.kind === "project" &&
      evidence.commits.length === 0 &&
      evidence.uncommitted.length === 0
    ) {
      // TODO: 后续升级为「按任务意图判断是否本应产生变更」，v1 一律标 unverified。
      payload.state = "unverified"
    }

    const now = new Date()
    const id = makeId(payload, now)

    // T16 写时蒸馏：先定标题/摘要/标签，再落盘（失败卡也必须留痕）。
    payload.title = deriveTitle(payload)
    payload.summary = deriveSummary(payload)
    payload.tags = parseTags(payload.receipt)
    if (!payload.tags.length) payload.tags = fallbackTags(payload.title, payload.summary, payload.project)

    const receiptText =
      String(payload.receipt || "").trim() ||
      (payload.error ? `失败：${payload.error}\n` : "")

    mkdirSync(join(MEM_DIR, "inbox"), { recursive: true })
    mkdirSync(join(MEM_DIR, "events"), { recursive: true })
    writeFileSync(join(MEM_DIR, "inbox", `${id}.md`), receiptText, "utf8")
    writeFileSync(join(MEM_DIR, "events", `${id}.md`), writeEventCard(payload, evidence, id, now), "utf8")

    const result = commitCard(id, payload)
    if (!result.ok) throw new Error(result.error)
    process.exit(0)
  } catch (e) {
    logError(hub, `record failed：${e?.stack || e}`)
    process.exit(0)
  }
}

main()
