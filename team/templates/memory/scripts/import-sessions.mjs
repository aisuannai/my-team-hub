#!/usr/bin/env node
/**
 * import-sessions.mjs — 历史会话导入（T7 冷启动，一次性脚本）
 *
 * 从本机 OpenCode 服务拉取 hub 与 registry 项目目录下的历史会话，
 * 逐会话调用 opencode-go/glm-5.3-flash 提炼成 L1 事件卡片：
 *   inbox/<id>.md  原文（角色 + 文本，逐条 markdown）
 *   events/<id>.md 卡片，source: import:<sessionID>
 *
 * 铁律：
 * - 不读任何 API key，模型调用走 `opencode run` 子进程，由 OpenCode 自己鉴权。
 * - 宁缺毋滥：无信息量的寒暄/测试会话 skip，不落卡。
 * - 幂等：按 source 里的 sessionID 查 events/，已导跳过。
 * - 单会话失败只写 private/hook-error.log，继续下一个。
 * - 只本地 commit，不 push；不碰 remember.mjs 与现有卡片。
 *
 * 用法：
 *   node scripts/import-sessions.mjs --hub /home/code/my-team-hub --dry-run
 *   node scripts/import-sessions.mjs --hub ../my-team-hub --limit 3
 *   node scripts/import-sessions.mjs [--hub <dir>] [--machine <名>] [--project hub] [--all] [--concurrency 2]
 *
 * --hub 指向 hub 仓库根目录（内含 team/registry.json），优先级：
 *   --hub 参数 > 环境变量 TEAM_HUB_DIR > Windows 旧默认值 D:\code\code\muilt_agent_manager
 * --machine 写入卡片 machine 字段（哪台机器落的账），优先级：
 *   --machine 参数 > hub .opencode/opencode.json 的 options.memory.machine > 本机 hostname()
 */
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MEM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..")
/** hub 仓库根目录；运行时由 --hub / TEAM_HUB_DIR 覆盖（见 main）。 */
let HUB_DIR = process.env.TEAM_HUB_DIR || "D:\\code\\code\\muilt_agent_manager"
/** 卡片 machine 字段；运行时由 --machine / hub 配置解析（见 resolveMachine）。 */
let MACHINE = ""
const DEFAULT_MODEL = "opencode-go/glm-5.3-flash"
const MAX_TRANSCRIPT_CHARS = 60000
const MAX_INBOX_BYTES = 2 * 1024 * 1024
const CALL_TIMEOUT_MS = 180000
const COMMIT_BATCH = 10

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith("--")) continue
    const key = a.slice(2)
    const val = argv[i + 1]
    if (val === undefined || val.startsWith("--")) out[key] = true
    else {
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

/** 卡片 machine 字段：--machine > hub 配置 options.memory.machine > hostname()。 */
function resolveMachine(args) {
  if (typeof args.machine === "string" && args.machine.trim()) return args.machine.trim()
  try {
    const cfg = JSON.parse(readText(join(HUB_DIR, ".opencode", "opencode.json")))
    const m = cfg?.options?.memory?.machine
    if (typeof m === "string" && m.trim()) return m.trim()
  } catch {}
  return hostname() || "local"
}

function pad(n) {
  return String(n).padStart(2, "0")
}

function slug(s, fallback) {
  const v = String(s || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return v || fallback
}

function clip(s, max) {
  const chars = Array.from(String(s || "").trim())
  if (chars.length <= max) return chars.join("")
  return `${chars.slice(0, Math.max(1, max - 1)).join("")}…`
}

function normDir(d) {
  return String(d || "")
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase()
}

function git(args) {
  return spawnSync("git", args, {
    cwd: MEM_DIR,
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
}

function logError(sessionID, message) {
  const line = `${new Date().toISOString()} import ${sessionID || "-"}：${message}\n`
  try {
    mkdirSync(join(MEM_DIR, "private"), { recursive: true })
    appendFileSync(join(MEM_DIR, "private", "hook-error.log"), line, "utf8")
  } catch {}
}

/** OpenCode 可执行文件：优先环境变量，其次本机 nvm 安装，最后退回 PATH 里的包装器。 */
function opencodeBin() {
  const candidates = [
    process.env.OPENCODE_BIN,
    "C:\\nvm4w\\nodejs\\node_modules\\@opencode\\cli\\bin\\opencode.exe",
    join(dirname(process.execPath), "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return c
    } catch {}
  }
  return process.platform === "win32" ? "opencode.cmd" : "opencode"
}

const OPENCODE = opencodeBin()

function apiGet(path) {
  const r = spawnSync(OPENCODE, ["api", "get", path], {
    cwd: HUB_DIR,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    maxBuffer: 128 * 1024 * 1024,
    shell: OPENCODE.endsWith(".cmd"),
  })
  if (r.status !== 0) {
    const detail = r.error
      ? `${r.error.message}（cwd=${HUB_DIR}）`
      : String(r.stderr || r.stdout || "").trim().slice(0, 300)
    throw new Error(`opencode api ${path} 失败：${detail}`)
  }
  return JSON.parse(r.stdout)
}

/** 列会话；follow cursor.next，按 id 去重。 */
function listSessions(directory) {
  const seen = new Set()
  const out = []
  let cursor = null
  let lastCursor = null
  for (let page = 0; page < 20; page += 1) {
    const query = cursor
      ? `?limit=500&cursor=${encodeURIComponent(cursor)}`
      : `?limit=500&order=asc${directory ? `&directory=${encodeURIComponent(directory)}` : ""}`
    const j = apiGet(`/api/session${query}`)
    for (const s of j.data || []) {
      if (!s?.id || seen.has(s.id)) continue
      seen.add(s.id)
      out.push(s)
    }
    const next = j.cursor?.next
    if (!next || next === lastCursor || !(j.data || []).length) break
    lastCursor = cursor
    cursor = next
  }
  return out
}

/** 拉一个会话的全部消息；follow cursor.next。 */
function fetchMessages(sessionID) {
  const out = []
  let cursor = null
  let lastCursor = null
  for (let page = 0; page < 30; page += 1) {
    const query = cursor
      ? `?limit=200&cursor=${encodeURIComponent(cursor)}`
      : "?limit=200&order=asc"
    const j = apiGet(`/api/session/${sessionID}/message${query}`)
    out.push(...(j.data || []))
    const next = j.cursor?.next
    if (!next || next === lastCursor || !(j.data || []).length) break
    lastCursor = cursor
    cursor = next
  }
  return out
}

function messageText(m) {
  if (m?.type === "user") return String(m.text || "")
  if (m?.type === "assistant") {
    return (m.content || [])
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
  }
  return ""
}

function buildTranscript(messages) {
  const parts = []
  for (const m of messages) {
    const text = messageText(m).trim()
    if (!text) continue
    parts.push(`### ${m.type === "user" ? "user" : "assistant"}\n${text}`)
  }
  return { text: parts.join("\n\n"), turns: parts.length, count: messages.length }
}

function truncate(text, max) {
  if (text.length <= max) return { text, cut: 0 }
  const head = Math.floor(max * 0.25)
  const tail = max - head
  return {
    text: `${text.slice(0, head)}\n\n…（中间省略 ${text.length - max} 字）…\n\n${text.slice(-tail)}`,
    cut: text.length - max,
  }
}

function extractModelText(logText) {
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

function runModel(prompt) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(OPENCODE, ["run", "--model", process.env.IMPORT_MODEL || DEFAULT_MODEL, "--format", "json", "--archived"], {
      cwd: MEM_DIR,
      env: process.env,
      windowsHide: true,
      shell: OPENCODE.endsWith(".cmd"),
    })
    let out = ""
    let err = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {}
      reject(new Error(`模型调用超时（${CALL_TIMEOUT_MS / 1000}s）`))
    }, CALL_TIMEOUT_MS)
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("error", (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) reject(new Error(`opencode run 退出码 ${code}：${err.trim().slice(0, 300)}`))
      else resolvePromise(out)
    })
    child.stdin.on("error", () => {})
    child.stdin.write(prompt)
    child.stdin.end()
  })
}

function parseModelJson(text) {
  let s = String(text || "").trim()
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
  const a = s.indexOf("{")
  const b = s.lastIndexOf("}")
  if (a >= 0 && b > a) s = s.slice(a, b + 1)
  return JSON.parse(s)
}

function buildPrompt(session, transcript) {
  return `你是团队记忆库的历史会话提炼员。下面是一段 OpenCode 编程会话的转录（角色 + 文本，已去掉工具调用细节）。请把它提炼成一条经验卡片，严格只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释。

字段：
{"skip": true|false, "project": "…", "task": "≤40字", "type": "work_task|work_fact|work_method|work_artifact", "state": "succeeded|failed|partial|unknown", "summary": "≤200字", "leftovers": ["…"]}

判定规则：
- 宁缺毋滥：纯寒暄、无信息量的测试会话（只有“仅回复 OK/在吗/测试”、空会话、重复心跳）→ skip=true，其余字段留空。
- 有实际工作、事实、方法或产物 → skip=false。
- 四分类：work_task=干了什么活（默认）；work_fact=了解到的事实/约束；work_method=验证过的方法/套路；work_artifact=产出了什么物。
- state 从会话结尾的结论判断；判不出用 unknown（历史会话没有回执，unknown 是诚实值）。
- task 不超过 40 字；summary 不超过 200 字，写清“做了什么、结果如何、关键结论”。
- leftovers 只写明确遗留的问题，没有就 []。
- project 固定写 "${session.project}"，不要自创。

已知信息：
- project: ${session.project}
- 目录: ${session.dir}
- 会话时间: ${session.date}
- 会话标题: ${session.title}

会话转录：

${transcript}`
}

async function classify(session, transcriptText) {
  const prompt = buildPrompt(session, transcriptText)
  let raw = await runModel(prompt)
  let text = extractModelText(raw)
  try {
    return { ok: true, data: parseModelJson(text) }
  } catch {}
  const retryPrompt = `${prompt}\n\n注意：上一次输出无法解析为合法 JSON。请重新只输出一个 JSON 对象本身（不要解释、不要代码块），字段必须完整。`
  raw = await runModel(retryPrompt)
  text = extractModelText(raw)
  return { ok: true, data: parseModelJson(text) }
}

function normalizeCard(obj, session) {
  const types = ["work_task", "work_fact", "work_method", "work_artifact"]
  const states = ["succeeded", "failed", "partial", "unknown"]
  return {
    skip: obj?.skip === true,
    project: session.project,
    task: clip(obj?.task || session.title || session.project, 40) || session.project,
    type: types.includes(obj?.type) ? obj.type : "work_task",
    state: states.includes(obj?.state) ? obj.state : "unknown",
    summary: clip(obj?.summary, 200),
    leftovers: Array.isArray(obj?.leftovers)
      ? obj.leftovers.map((x) => clip(String(x), 120)).filter(Boolean).slice(0, 10)
      : [],
  }
}

function stamp(d) {
  const y = d.getFullYear()
  const m = pad(d.getMonth() + 1)
  const day = pad(d.getDate())
  const hh = pad(d.getHours())
  const mm = pad(d.getMinutes())
  return { id: `${y}-${m}-${day}T${hh}${mm}`, date: `${y}-${m}-${day} ${hh}:${mm}` }
}

function makeId(project, d) {
  const s = stamp(d)
  for (let i = 0; i < 20; i += 1) {
    const id = `${s.id}-${slug(project, "task")}-${randomBytes(2).toString("hex")}`
    if (!existsSync(join(MEM_DIR, "events", `${id}.md`)) && !existsSync(join(MEM_DIR, "inbox", `${id}.md`))) return id
  }
  return `${s.id}-${slug(project, "task")}-${randomBytes(3).toString("hex")}`
}

function yamlString(s) {
  return JSON.stringify(String(s))
}

function yamlArray(items) {
  return `[${items.map((s) => JSON.stringify(String(s))).join(", ")}]`
}

function cardBody(session, card, id, inboxRel) {
  return (
    `---\n` +
    `id: ${id}\n` +
    `date: ${session.date}\n` +
    `machine: ${MACHINE}\n` +
    `project: ${slug(card.project, "unknown")}\n` +
    `task: ${yamlString(card.task)}\n` +
    `source: import:${session.id}\n` +
    `type: ${card.type}\n` +
    `state: ${card.state}\n` +
    `evidence:\n` +
    `  commits: []\n` +
    `  uncommitted: []\n` +
    `leftovers: ${yamlArray(card.leftovers)}\n` +
    `verified: false\n` +
    `---\n` +
    `${card.summary || card.task}\n\n` +
    `> 历史导入，无现场证据；原文见 ${inboxRel}（会话 ${session.id}）\n`
  )
}

function inboxBody(session, transcript, count) {
  const header =
    `# 会话导入：${session.title}\n\n` +
    `- sessionID: ${session.id}\n` +
    `- 目录: ${session.dir}\n` +
    `- 时间: ${session.date}\n` +
    `- 消息数: ${count}\n` +
    `- 来源: import:${session.id}\n\n` +
    `---\n\n`
  let body = header + transcript + "\n"
  const bytes = Buffer.byteLength(body, "utf8")
  if (bytes > MAX_INBOX_BYTES) {
    const raw = Buffer.from(body, "utf8").subarray(0, MAX_INBOX_BYTES).toString("utf8")
    body = `${raw}\n\n> 原文超长，已截断（原 ${Math.round(bytes / 1024)} KB）。\n`
  }
  return body
}

function importedSessionIDs() {
  const ids = new Set()
  const dir = join(MEM_DIR, "events")
  if (!existsSync(dir)) return ids
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue
    const head = readText(join(dir, file)).slice(0, 2000)
    const m = head.match(/^source:\s*import:(ses_[A-Za-z0-9]+)\s*$/m)
    if (m) ids.add(m[1])
  }
  return ids
}

function commitBatch(results, label) {
  if (!results.length) return true
  const paths = results.flatMap((r) => [`inbox/${r.id}.md`, `events/${r.id}.md`])
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const add = git(["add", "--", ...paths])
    if (add.status !== 0) {
      logError("batch", `git add 失败：${String(add.stderr || add.stdout || "").trim()}`)
      continue
    }
    const msg = `memory(import): ${label} (${results.length} 会话)`
    const commit = git(["commit", "-m", msg])
    if (commit.status === 0) return true
    const detail = String(commit.stderr || commit.stdout || "").trim()
    if (!/index\.lock/i.test(detail)) {
      logError("batch", `git commit 失败：${detail}`)
      return false
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300 * (attempt + 1))
  }
  return false
}

function loadScopes() {
  const scopes = [{ key: "hub", dir: HUB_DIR }]
  try {
    const reg = JSON.parse(readText(join(HUB_DIR, "team", "registry.json")))
    for (const [key, value] of Object.entries(reg?.projects || {})) {
      if (value?.directory) scopes.push({ key, dir: String(value.directory) })
    }
  } catch (e) {
    logError("-", `registry.json 读取失败：${e?.message || e}`)
  }
  return scopes
}

function projectForDir(dir, scopes) {
  const d = normDir(dir)
  const hit = scopes.find((s) => normDir(s.dir) === d)
  if (hit) return hit.key
  const base = String(dir || "").split(/[\\/]/).filter(Boolean).pop() || "unknown"
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(base)) return "workspace"
  return slug(base, "unknown")
}

async function pool(items, concurrency, fn) {
  let index = 0
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (true) {
      const i = index
      index += 1
      if (i >= items.length) return
      await fn(items[i], i)
    }
  })
  await Promise.all(workers)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.hub) HUB_DIR = resolve(String(args.hub))
  if (!existsSync(HUB_DIR)) throw new Error(`hub 目录不存在：${HUB_DIR}（用 --hub <dir> 或 TEAM_HUB_DIR 指定）`)
  MACHINE = resolveMachine(args)
  const scopes = loadScopes()
  const dryRun = Boolean(args["dry-run"])
  const limit = args.limit ? Number.parseInt(String(args.limit), 10) : 0
  const concurrency = args.concurrency ? Math.max(1, Number.parseInt(String(args.concurrency), 10)) : 2

  let selectedScopes = scopes
  if (args.project) {
    const key = String(args.project).toLowerCase()
    selectedScopes = scopes.filter((s) => s.key.toLowerCase() === key || normDir(s.dir).endsWith(`\\${key}`))
    if (!selectedScopes.length) throw new Error(`未知 --project：${args.project}（可选：${scopes.map((s) => s.key).join(" / ")}）`)
  }

  // 1) 拉会话清单
  const raw = []
  if (args.all) {
    for (const s of listSessions("")) raw.push({ ...s, _dir: s.location?.directory })
  } else {
    for (const scope of selectedScopes) {
      for (const s of listSessions(scope.dir)) raw.push({ ...s, _dir: scope.dir })
    }
  }
  const dedup = new Map()
  for (const s of raw) if (!dedup.has(s.id)) dedup.set(s.id, s)
  const sessions = [...dedup.values()]
    .map((s) => {
      const dir = String(s._dir || s.location?.directory || "")
      const created = new Date(Number(s.time?.created || Date.now()))
      const st = stamp(created)
      return {
        id: s.id,
        title: String(s.title || "（无标题）"),
        dir,
        project: projectForDir(dir, scopes),
        created: Number(s.time?.created || 0),
        date: st.date,
      }
    })
    .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))

  const scoped = limit > 0 ? sessions.slice(0, limit) : sessions
  const already = importedSessionIDs()

  console.log(`范围：${args.all ? "全部目录" : selectedScopes.map((s) => `${s.key}=${s.dir}`).join("  ")}`)
  console.log(`会话总数：${sessions.length}${limit ? `，本次处理前 ${scoped.length} 个` : ""}；已导入：${already.size}\n`)

  // 2) dry-run：只列清单（含消息条数）
  if (dryRun) {
    let imported = 0
    for (let i = 0; i < scoped.length; i += 1) {
      const s = scoped[i]
      let count = "?"
      try {
        count = buildTranscript(fetchMessages(s.id)).count
      } catch (e) {
        count = `错误：${e.message.slice(0, 40)}`
      }
      const mark = already.has(s.id) ? "已导入" : "待导入"
      if (already.has(s.id)) imported += 1
      console.log(`[${String(i + 1).padStart(3)}] ${s.date}  ${s.project.padEnd(13)}  ${String(count).padStart(4)} 条  ${mark}  ${s.title}`)
      console.log(`      目录：${s.dir}`)
    }
    console.log(`\n合计 ${scoped.length} 个：待导入 ${scoped.length - imported}，已导入 ${imported}`)
    return
  }

  // 3) 逐会话导入（模型调用并发，落盘与提交在本进程内串行）
  const counters = { imported: 0, skippedExisting: 0, skippedByModel: 0, skippedEmpty: 0, failed: 0 }
  const skips = []
  const failures = []
  const batch = []
  let done = 0

  await pool(scoped, concurrency, async (s) => {
    done += 1
    const tag = `[${done}/${scoped.length}] ${s.date} ${s.project}`
    if (already.has(s.id)) {
      counters.skippedExisting += 1
      console.log(`${tag} 已导入，跳过：${s.title}`)
      return
    }
    try {
      const messages = fetchMessages(s.id)
      const built = buildTranscript(messages)
      if (!built.text.trim()) {
        counters.skippedEmpty += 1
        skips.push({ id: s.id, title: s.title, reason: "无用户/助手文本" })
        console.log(`${tag} 空会话，跳过：${s.title}`)
        return
      }
      const { text: transcript, cut } = truncate(built.text, MAX_TRANSCRIPT_CHARS)
      const result = await classify(s, transcript)
      const card = normalizeCard(result.data, s)
      if (card.skip) {
        counters.skippedByModel += 1
        skips.push({ id: s.id, title: s.title, reason: `模型判定无信息量（${built.turns} 轮）` })
        console.log(`${tag} 模型判定 skip：${s.title}`)
        return
      }
      const id = makeId(s.project, new Date(s.created))
      const inboxRel = `inbox/${id}.md`
      mkdirSync(join(MEM_DIR, "inbox"), { recursive: true })
      mkdirSync(join(MEM_DIR, "events"), { recursive: true })
      writeFileSync(join(MEM_DIR, inboxRel), inboxBody(s, transcript, built.count), "utf8")
      writeFileSync(join(MEM_DIR, "events", `${id}.md`), cardBody(s, card, id, inboxRel), "utf8")
      counters.imported += 1
      batch.push({ id })
      console.log(`${tag} ✅ ${card.type}/${card.state} ${id}${cut ? `（转录截断 ${cut} 字）` : ""}`)
      if (batch.length >= COMMIT_BATCH) {
        const items = batch.splice(0, batch.length)
        const ok = commitBatch(items, `${s.project} 等`)
        if (!ok) {
          counters.failed += 1
          failures.push({ id: s.id, title: s.title, reason: "本批 git 提交失败" })
        }
      }
    } catch (e) {
      counters.failed += 1
      const reason = String(e?.message || e)
      failures.push({ id: s.id, title: s.title, reason })
      logError(s.id, reason)
      console.log(`${tag} ❌ 失败：${reason.slice(0, 120)}`)
    }
  })

  if (batch.length) {
    const ok = commitBatch(batch.splice(0, batch.length), "导入收尾")
    if (!ok) counters.failed += 1
  }

  // 4) 运行小结（private/ 不入库）
  const summary = [
    `# import-sessions 运行 ${new Date().toISOString()}`,
    `范围：${args.all ? "全部目录" : selectedScopes.map((s) => s.key).join(", ")}`,
    `处理：${scoped.length}，导入：${counters.imported}，已存在跳过：${counters.skippedExisting}，模型 skip：${counters.skippedByModel}，空会话 skip：${counters.skippedEmpty}，失败：${counters.failed}`,
    "",
    "## 跳过",
    ...skips.map((x) => `- ${x.id} ${x.title}：${x.reason}`),
    "",
    "## 失败",
    ...failures.map((x) => `- ${x.id} ${x.title}：${x.reason}`),
    "",
  ].join("\n")
  try {
    mkdirSync(join(MEM_DIR, "private"), { recursive: true })
    writeFileSync(join(MEM_DIR, "private", "import-last-run.log"), summary, "utf8")
  } catch {}
  console.log(`\n${summary.split("\n").slice(2, 3)[0]}`)
}

main().catch((e) => {
  logError("-", `import 主流程失败：${e?.stack || e}`)
  console.error(`导入失败：${e?.message || e}`)
  process.exit(1)
})
