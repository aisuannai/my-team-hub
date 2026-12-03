#!/usr/bin/env node
/**
 * team-dispatch.mjs — 跨平台任务派发器（Windows / macOS / Linux）
 *
 * 设计目标：不依赖 bash / setsid / python3 / /tmp，Windows 原生可用。
 * 语义对齐旧版 bin/team-dispatch：
 *   - 模型解析：项目 .opencode 配置 > registry.projects.<项目>.model
 *     团队头：hub 配置 > registry.teams.<团队>.model
 *   - 没有模型直接报错，绝不回落免费默认模型
 *   - --dry-run 只打印解析结果
 *   - --wait 前台等待，--timeout 配 --wait
 *   - 默认后台运行，写 status.json（pid/sessionID/exitCode/log/startedAt）
 *   - --resume [ses_xxx] 走 opencode run --session 续聊
 *
 * 额外：默认不再 --archived，派发会话会出现在 OpenCode 会话列表里；
 *       需要隐藏时显式加 --archived。
 */
import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { randomBytes } from "node:crypto"
import { buildRecallBlockAsync, makeHttpJudge } from "../plugins/team-kit/src/recall.mjs"

const SELF = fileURLToPath(import.meta.url)
const HUB_DIR = resolve(dirname(SELF), "..")
const REGISTRY = join(HUB_DIR, "team", "registry.json")
const IS_WIN = process.platform === "win32"
const OPENCODE_BIN = process.env.OPENCODE_BIN || (IS_WIN ? "opencode.cmd" : "opencode")
const LOG_DIR = process.env.TEAM_DISPATCH_LOG_DIR || join(tmpdir(), "opencode", "dispatch")
const MESSAGE = "Execute the attached task file. Follow its deliverables and report format."

const HELP = `用法: node bin/team-dispatch.mjs <项目名|团队名> <任务文件|-> [选项]

  <任务文件>       任务包 md 路径；传 - 表示从 stdin 读取任务正文
选项:
  --title <标题>   会话标题（默认 tX-<名字>-<时间戳>）
  --agent <名称>   指定 agent（项目默认取注册表 workerAgent；团队默认 team/<团队名>）
  --hub            按团队派发：目录=hub，模型取 teams.<团队>.model
  --wait           前台等待并回显输出（默认后台运行）
  --timeout <秒>   配合 --wait 的硬超时（默认 0 = 不超时）
  --dry-run        只打印解析结果与将执行的命令，不真正运行
  --resume [id]    续聊已有会话；不传 id 时读该项目最近一次 status.json
  --session <id>   等价于 --resume <id>
  --archived       把会话创建为 archived（默认不隐藏，便于 GUI 查看）
  --model <m>      临时覆盖解析出的模型（provider/model）
  -h, --help       显示本帮助

模型优先级:
  项目：项目 .opencode 配置的 model > registry.projects.<项目>.model
  团队：hub .opencode 配置的 model > registry.teams.<团队>.model
  两处都没有 → 报错退出，不会回落到免费模型。

产物:
  日志与 status.json 默认写到系统临时目录下的 opencode/dispatch/
  可用环境变量 TEAM_DISPATCH_LOG_DIR 覆盖。

记忆:
  派单前按记忆库 loadouts/ + 关键词附「记忆提醒」（最多 3 卡 / 500 字 / 2 秒）；
  失败或超时静默跳过，不影响派发。记忆库位置优先级：
  TEAM_MEMORY_DIR > hub .opencode/opencode.json 的 options.memory.dir。`

function die(msg, code = 1) {
  console.error(`team-dispatch: ${msg}`)
  process.exit(code)
}

/** 去掉 JSONC 的注释与尾逗号；只在字符串外生效，避免误伤 URL / 正则。 */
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
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

function loadRegistry() {
  if (!existsSync(REGISTRY)) {
    die(`找不到注册表：${REGISTRY}\n先执行 /team/add-project 或从 team/registry.example.json 复制。`)
  }
  const r = readJsonc(REGISTRY)
  if (!r.ok) die(`注册表解析失败：${r.error}`)
  return r.value
}

function normalizeModel(v) {
  if (typeof v === "string") return v.trim()
  if (v && typeof v === "object") {
    const base = [v.providerID, v.model ?? v.id].filter(Boolean).join("/")
    const variant = typeof v.variant === "string" && v.variant && v.variant !== "default" ? `#${v.variant}` : ""
    return base ? base + variant : ""
  }
  return ""
}

function readProjectModel(dir) {
  const candidates = [
    join(dir, ".opencode", "opencode.json"),
    join(dir, ".opencode", "opencode.jsonc"),
    join(dir, "opencode.json"),
    join(dir, "opencode.jsonc"),
  ]
  for (const path of candidates) {
    if (!existsSync(path)) continue
    const r = readJsonc(path)
    if (!r.ok) die(`项目配置解析失败：${path}\n${r.error}`)
    const model = normalizeModel(r.value?.model)
    if (model) return { model, file: path }
  }
  return { model: "", file: "" }
}

/** 机器本地的记忆库配置：TEAM_MEMORY_DIR > hub .opencode/opencode.json 的 options.memory。 */
function readMemoryConfig() {
  const recallOf = (src) => ({
    judge: src && typeof src.judge === "string" && src.judge.trim() ? src.judge.trim() : "off",
    judgeUrl: String(src?.judgeUrl || "").trim(),
    judgeModel: String(src?.judgeModel || "").trim(),
    judgeKeyEnv: String(src?.judgeKeyEnv || "").trim(),
    judgeTimeoutMs: Math.max(200, Math.min(10_000, Number(src?.judgeTimeoutMs) || 1500)),
  })
  const envDir = String(process.env.TEAM_MEMORY_DIR || "").trim()
  if (envDir) {
    return {
      dir: isAbsolute(envDir) ? envDir : resolve(HUB_DIR, envDir),
      machine: "env",
      recall: { judge: "off", judgeUrl: "", judgeModel: "", judgeKeyEnv: "", judgeTimeoutMs: 1500 },
    }
  }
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
      return {
        dir: isAbsolute(dir) ? dir : resolve(HUB_DIR, dir),
        machine: String(mem.machine || "windows-home"),
        recall: recallOf(r.value?.options?.recall),
      }
    }
  }
  return null
}

const EMPTY_RECALL = { markdown: "", cards: [], candidates: 0, elapsedMs: 0, degraded: [] }

/** 装备式召回：失败/超时静默为空，派单不依赖它。团队派单传成员项目清单（v2-A3）。 */
async function recallForDispatch(project, agent, text, projects = []) {
  try {
    const mem = readMemoryConfig()
    if (!mem) return EMPTY_RECALL
    const judgeFn =
      mem.recall?.judge === "http" && mem.recall?.judgeUrl
        ? makeHttpJudge({
            url: mem.recall.judgeUrl,
            model: mem.recall.judgeModel,
            keyEnv: mem.recall.judgeKeyEnv,
            timeoutMs: mem.recall.judgeTimeoutMs,
          })
        : null
    const r = await buildRecallBlockAsync(mem.dir, {
      project,
      ...(projects.length ? { projects } : {}),
      bot: agent,
      text,
      doctrine: true,
      judge: mem.recall?.judge,
      ...(judgeFn ? { judgeFn, judgeTimeoutMs: mem.recall?.judgeTimeoutMs } : {}),
      hint: true,
    })
    return {
      markdown: r.markdown,
      cards: r.cards,
      candidates: r.candidates,
      elapsedMs: r.elapsedMs,
      degraded: r.degraded,
    }
  } catch (e) {
    appendHookError(`召回异常：${e?.stack || e}`)
    return EMPTY_RECALL
  }
}

function appendHookError(message) {
  try {
    mkdirSync(join(HUB_DIR, ".opencode"), { recursive: true })
    appendFileSync(join(HUB_DIR, ".opencode", "hook-error.log"), `${new Date().toISOString()} ${message}\n`, "utf8")
  } catch {}
}

/** fire-and-forget：记忆钩子，失败不影响派发。 */
function fireMemoryHook(statusPath) {
  try {
    const mem = readMemoryConfig()
    if (!mem) return
    const script = join(mem.dir, "scripts", "remember.mjs")
    if (!existsSync(script)) {
      appendHookError(`remember.mjs 不存在：${script}`)
      return
    }
    const hook = spawn(process.execPath, [script, "--status", statusPath, "--hub", HUB_DIR], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: HUB_DIR,
    })
    hook.on("error", (e) => appendHookError(`spawn 失败：${String(e)}`))
    hook.unref()
  } catch (e) {
    appendHookError(`记忆钩子异常：${e?.stack || e}`)
  }
}

function listModels() {
  const r = spawnSync(OPENCODE_BIN, ["models"], {
    shell: IS_WIN,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  })
  if (r.error) die(`无法执行 ${OPENCODE_BIN} models：${r.error.message}`)
  if (r.status !== 0) die(`opencode models 失败（exit ${r.status}）：${String(r.stderr || "").trim()}`)
  return String(r.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function assertModel(model) {
  const base = model.split("#")[0]
  const models = listModels()
  if (!models.includes(model) && !models.includes(base)) {
    die(
      `模型不可用：${model}\n` +
        `可能拼错或已下线。用 \`opencode models | grep <关键词>\` 查看可用列表（Windows 可用 Select-String）。`,
    )
  }
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeKey(s) {
  return String(s || "task").replace(/[^A-Za-z0-9._-]+/g, "_")
}

function slug(s, fallback) {
  const v = String(s || "")
    .replace(/[^\x20-\x7E]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return v || fallback
}

function quoteWin(a) {
  if (a === "") return '""'
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(a)) return a
  return `"${String(a).replace(/"/g, "")}"`
}

function shellArgs(args) {
  return IS_WIN ? args.map(quoteWin) : args
}

function spawnCli(args, options) {
  if (!IS_WIN) return spawn(OPENCODE_BIN, args, options)
  // Windows 的 .cmd/.bat 不能直接 CreateProcess；统一走 cmd /c call "bin" args。
  const line = `call "${OPENCODE_BIN}" ${args.map(quoteWin).join(" ")}`
  return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", line], {
    ...options,
    shell: false,
    windowsVerbatimArguments: true,
  })
}

function buildArgs({ agent, title, model, taskPath, sessionID, archived, prompt }) {
  const args = ["run", "--agent", agent, "--title", title, "--auto", "--format", "json", "--model", model]
  if (archived) args.push("--archived")
  if (sessionID) args.push("--session", sessionID)
  args.push("--file", taskPath, prompt || MESSAGE)
  return args
}

function writeJsonAtomic(path, obj) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  const text = JSON.stringify(obj, null, 2) + "\n"
  writeFileSync(tmp, text, "utf8")
  try {
    renameSync(tmp, path)
  } catch {
    writeFileSync(path, text, "utf8")
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

function updateStatus(path, patch) {
  let cur = {}
  try {
    cur = JSON.parse(readFileSync(path, "utf8"))
  } catch {}
  writeJsonAtomic(path, { ...cur, ...patch, updatedAt: new Date().toISOString() })
}

function killTree(child) {
  if (!child?.pid) return
  if (IS_WIN) {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true })
    } catch {}
  } else {
    try {
      child.kill("SIGTERM")
    } catch {}
    setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
    }, 5000).unref?.()
  }
}

function runJob(job, opts = {}) {
  return new Promise((resolvePromise) => {
    mkdirSync(dirname(job.log), { recursive: true })
    const out = createWriteStream(job.log, { flags: "a" })
    let sessionID = job.sessionID || ""
    let timedOut = false
    let tail = ""
    const startedAt = new Date().toISOString()
    updateStatus(job.status, { ...job.meta, state: "running", startedAt, pid: null, sessionID: sessionID || null })

    let child
    try {
      child = spawnCli(job.args, {
        cwd: job.workdir,
        detached: !!opts.detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      })
    } catch (e) {
      out.end()
      updateStatus(job.status, {
        ...job.meta,
        state: "failed",
        exitCode: 127,
        error: String(e),
        startedAt,
        endedAt: new Date().toISOString(),
        sessionID: sessionID || null,
      })
      fireMemoryHook(job.status)
      resolvePromise(127)
      return
    }

    updateStatus(job.status, { pid: child.pid, runnerPid: process.pid })

    const scan = (buf) => {
      const text = buf.toString("utf8")
      if (opts.live) process.stdout.write(buf)
      if (sessionID) return
      tail = (tail + text).slice(-8192)
      const m = tail.match(/ses_[A-Za-z0-9]{8,}/)
      if (m) {
        sessionID = m[0]
        updateStatus(job.status, { sessionID })
      }
    }
    child.stdout?.on("data", (b) => {
      out.write(b)
      scan(b)
    })
    child.stderr?.on("data", (b) => {
      out.write(b)
      scan(b)
    })

    let timer
    if (job.timeoutSec > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killTree(child)
      }, job.timeoutSec * 1000)
    }

    child.on("error", (e) => {
      if (timer) clearTimeout(timer)
      out.end()
      updateStatus(job.status, {
        ...job.meta,
        state: "failed",
        exitCode: 127,
        error: String(e),
        startedAt,
        endedAt: new Date().toISOString(),
        sessionID: sessionID || null,
      })
      fireMemoryHook(job.status)
      resolvePromise(127)
    })

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer)
      out.end()
      const exitCode = typeof code === "number" ? code : signal ? 1 : 0
      const state = timedOut ? "timeout" : exitCode === 0 ? "succeeded" : "failed"
      updateStatus(job.status, {
        ...job.meta,
        state,
        exitCode,
        signal: signal || null,
        timedOut,
        endedAt: new Date().toISOString(),
        sessionID: sessionID || null,
      })
      fireMemoryHook(job.status)
      resolvePromise(exitCode)
    })
  })
}

function findLatestSession(key) {
  if (!existsSync(LOG_DIR)) return ""
  const prefix = `${safeKey(key)}-`
  const rows = []
  for (const file of readdirSync(LOG_DIR)) {
    if (!file.startsWith(prefix) || !file.endsWith(".status.json")) continue
    const path = join(LOG_DIR, file)
    try {
      const status = JSON.parse(readFileSync(path, "utf8"))
      if (!status.sessionID) continue
      rows.push({ sessionID: status.sessionID, mtime: statSync(path).mtimeMs })
    } catch {}
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  return rows[0]?.sessionID || ""
}

function formatCommand(args, cwd) {
  const q = (a) => (IS_WIN ? quoteWin(a) : /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`)
  return `(cd ${q(cwd)} && ${q(OPENCODE_BIN)} ${args.map(q).join(" ")})`
}

async function main() {
  const argv = process.argv.slice(2)

  if (argv[0] === "--runner") {
    const jobPath = argv[1]
    if (!jobPath) die("--runner 需要 job 文件路径")
    const job = JSON.parse(readFileSync(jobPath, "utf8"))
    const code = await runJob(job, { live: false })
    process.exit(code)
  }

  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    console.log(HELP)
    process.exit(0)
  }

  let project = ""
  let taskfile = ""
  let title = ""
  let agent = ""
  let hubMode = false
  let waitMode = false
  let timeoutSec = 0
  let dryRun = false
  let archived = false
  let resume = false
  let sessionID = ""
  let modelOverride = ""

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const need = () => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith("-")) die(`选项 ${a} 缺少参数`)
      i += 1
      return v
    }
    if (a === "--title") title = need()
    else if (a === "--agent") agent = need()
    else if (a === "--hub") hubMode = true
    else if (a === "--wait") waitMode = true
    else if (a === "--timeout") timeoutSec = Number(need())
    else if (a === "--dry-run") dryRun = true
    else if (a === "--archived") archived = true
    else if (a === "--model") modelOverride = need()
    else if (a === "--session") {
      sessionID = need()
      resume = true
    } else if (a === "--resume") {
      resume = true
      const v = argv[i + 1]
      if (v && !v.startsWith("-") && v.startsWith("ses_")) {
        sessionID = v
        i += 1
      }
    } else if (a === "--") {
      for (let j = i + 1; j < argv.length; j += 1) {
        if (!project) project = argv[j]
        else if (!taskfile) taskfile = argv[j]
        else die(`多余参数：${argv[j]}`)
      }
      break
    } else if (a === "-") {
      if (!taskfile) taskfile = "-"
      else die("多余参数：-")
    } else if (a.startsWith("-")) {
      die(`未知选项：${a}（--help 查看用法）`)
    } else if (!project) {
      project = a
    } else if (!taskfile) {
      taskfile = a
    } else {
      die(`多余参数：${a}`)
    }
  }

  if (!project) die("缺少项目名或团队名")
  if (!taskfile) die("缺少任务文件（或 - 从 stdin 读）")
  if (!Number.isFinite(timeoutSec) || timeoutSec < 0) die("--timeout 需要非负秒数")

  const reg = loadRegistry()
  const isTeam = hubMode
  const entry = isTeam ? reg.teams?.[project] : reg.projects?.[project]
  if (!entry) {
    const hint = isTeam
      ? `团队 ${project} 未登记。当前 teams：${Object.keys(reg.teams || {}).join(", ") || "（空）"}`
      : `项目 ${project} 未登记在注册表。先用 /team/add-project 接入。`
    die(hint)
  }

  const workdir = isTeam ? HUB_DIR : resolve(HUB_DIR, String(entry.directory || ""))
  if (!existsSync(workdir)) die(`工作目录不存在：${workdir}`)

  const cfg = readProjectModel(workdir)
  const entryModel = normalizeModel(isTeam ? entry.model : entry.model)
  const model = modelOverride.trim() || cfg.model || entryModel
  const modelSource = modelOverride.trim()
    ? "命令行 --model"
    : cfg.model
      ? "项目配置"
      : entryModel
        ? isTeam
          ? `teams.${project}.model`
          : `projects.${project}.model`
        : "无"

  if (!model) {
    die(
      (isTeam ? `团队 ${project}` : `项目 ${project}`) +
        ` 未配置模型：项目 .opencode 配置与注册表都没有 model。\n` +
        (isTeam
          ? `请先执行：/team/model ${project} <provider/model>（或 team_registry action=model team=${project}）`
          : `请先执行：/team/model ${project} <provider/model>（或用 team_registry action=model）`) +
        `\n不会回落到默认免费模型。`,
    )
  }

  const runAgent = agent || (isTeam ? `team/${project}` : entry.workerAgent || "worker")
  const ts = stamp()
  const defaultTitle = resume ? `tX-${slug(project, "task")}-resume-${ts}` : `tX-${slug(project, "task")}-${ts}`
  const runTitle = slug(title || defaultTitle, defaultTitle)

  if (resume && !sessionID) {
    sessionID = findLatestSession(project)
    if (!sessionID) die("找不到可续聊的 sessionID；请显式传 --resume ses_...（或先正常派发一次）")
  }

  if (!dryRun) assertModel(model)

  const absTask = taskfile === "-" ? "" : resolve(process.cwd(), taskfile)
  if (taskfile !== "-" && !existsSync(absTask)) die(`任务文件不存在：${absTask}`)
  let stdinText = ""
  if (taskfile === "-" && !dryRun) {
    stdinText = readFileSync(0, "utf8")
    if (!stdinText.trim()) die("stdin 任务正文为空")
  }

  // 派单前装备式召回：读记忆库文件拼「记忆提醒」，失败/超时静默跳过。
  // 提醒块含换行，不塞命令行（Windows cmd 会拆行），改为运行时追加到任务文件副本。
  const taskText = taskfile === "-" ? stdinText : readFileSync(absTask, "utf8")
  const recall = await recallForDispatch(
    project,
    runAgent,
    taskText,
    isTeam && Array.isArray(entry.projects) ? entry.projects.map(String) : [],
  )

  const runArgs = buildArgs({
    agent: runAgent,
    title: runTitle,
    model,
    taskPath: taskfile === "-" ? "<stdin-task>" : absTask,
    sessionID,
    archived,
  })

  if (dryRun) {
    console.log(`项目/团队: ${project}${isTeam ? "（团队）" : ""}`)
    console.log(`目录:   ${workdir}`)
    console.log(`模型:   ${model}（来源：${modelSource}）`)
    console.log(`Agent:  ${runAgent}`)
    console.log(`标题:   ${runTitle}`)
    if (sessionID) console.log(`续聊:   ${sessionID}`)
    console.log(`命令:   ${formatCommand(runArgs, workdir)}`)
    console.log(`状态:   ${join(LOG_DIR, `${safeKey(project)}-<时间戳>-<随机>.status.json`)}`)
    if (recall.markdown) {
      console.log(`记忆提醒: ${recall.cards.length} 张卡，召回 ${recall.elapsedMs}ms`)
      console.log(recall.markdown.split("\n").map((line) => `  ${line}`).join("\n"))
      console.log(`简报: 运行时追加到任务文件副本，原文件 ${taskfile === "-" ? "（stdin）" : absTask} 不改`)
    } else {
      console.log(`记忆提醒: 无（召回 ${recall.elapsedMs}ms）`)
    }
    if (recall.degraded.length) console.log(`召回降级: ${recall.degraded.join(", ")}`)
    process.exit(0)
  }

  mkdirSync(LOG_DIR, { recursive: true })
  const base = `${safeKey(project)}-${ts}-${randomBytes(3).toString("hex")}`
  const logPath = join(LOG_DIR, `${base}.log`)
  const statusPath = join(LOG_DIR, `${base}.status.json`)

  let taskPath = absTask
  const taskSource = taskfile === "-" ? "<stdin>" : absTask
  if (taskfile === "-") {
    taskPath = join(LOG_DIR, `${base}.task.md`)
    writeFileSync(taskPath, stdinText, "utf8")
  }
  if (recall.markdown) {
    taskPath = join(LOG_DIR, `${base}.task.md`)
    writeFileSync(taskPath, `${taskText.replace(/\s+$/, "")}\n\n${recall.markdown}\n`, "utf8")
  }

  const args = buildArgs({
    agent: runAgent,
    title: runTitle,
    model,
    taskPath,
    sessionID,
    archived,
  })

  const meta = {
    version: 1,
    project,
    mode: isTeam ? "team" : "project",
    agent: runAgent,
    model,
    modelSource,
    title: runTitle,
    workdir,
    task: taskPath,
    taskSource,
    log: logPath,
    status: statusPath,
    resumeOf: sessionID || null,
    recall: {
      cards: recall.cards.map((c) => c.path),
      elapsedMs: recall.elapsedMs,
      degraded: recall.degraded,
    },
  }

  if (waitMode) {
    console.log(`项目/团队: ${project}${isTeam ? "（团队）" : ""}`)
    console.log(`模型:   ${model}（来源：${modelSource}）`)
    console.log(`日志:   ${logPath}`)
    console.log(`状态:   ${statusPath}`)
    const job = {
      bin: OPENCODE_BIN,
      args,
      workdir,
      log: logPath,
      status: statusPath,
      timeoutSec,
      meta,
      sessionID: sessionID || "",
    }
    const code = await runJob(job, { live: true })
    process.exit(code)
  }

  const jobPath = join(LOG_DIR, `${base}.job.json`)
  const job = {
    bin: OPENCODE_BIN,
    args: shellArgs(args),
    workdir,
    log: logPath,
    status: statusPath,
    timeoutSec: 0,
    meta,
    sessionID: sessionID || "",
  }
  writeJsonAtomic(jobPath, job)
  writeJsonAtomic(statusPath, {
    ...meta,
    state: "starting",
    startedAt: new Date().toISOString(),
    pid: null,
    runnerPid: null,
    exitCode: null,
    sessionID: sessionID || null,
  })

  const child = spawn(process.execPath, [SELF, "--runner", jobPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  })
  child.unref()
  updateStatus(statusPath, { runnerPid: child.pid, state: "running" })

  console.log(`已派发（后台）`)
  console.log(`  项目/团队: ${project}${isTeam ? "（团队）" : ""}`)
  console.log(`  模型: ${model}（来源：${modelSource}）`)
  console.log(`  Agent: ${runAgent}`)
  console.log(`  PID: ${child.pid}`)
  console.log(`  状态: ${statusPath}`)
  console.log(`  日志: ${logPath}`)
  console.log(`  查看: 打开上面的日志；--resume 可续聊`)
}

main().catch((e) => die(e?.stack || String(e)))
