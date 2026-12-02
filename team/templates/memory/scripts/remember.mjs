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
  return {
    project: String(st.project || "unknown"),
    title: String(st.title || ""),
    sessionID: String(st.sessionID || ""),
    state: normalizeState(st.state),
    startedAt: String(st.startedAt || ""),
    workdir: String(st.workdir || ""),
    kind: st.mode === "team" ? "team" : "project",
    exitCode: st.exitCode ?? null,
    agent: String(st.agent || ""),
    hub,
    receipt,
    recall: st.recall && typeof st.recall === "object" ? st.recall : {},
    source: st.sessionID ? `dispatch:${st.sessionID}` : `script:${statusPath}`,
  }
}

function fromTask(json, hub) {
  const t = JSON.parse(json)
  let receipt = String(t.text || t.prompt || "")
  if (t.outputPath && existsSync(t.outputPath)) {
    const full = readText(t.outputPath)
    if (full) receipt = full
  }
  const sessionID = String(t.sessionID || "")
  return {
    project: String(t.project || t.target || "unknown"),
    title: String(t.title || ""),
    sessionID,
    state: normalizeState(t.state),
    startedAt: String(t.startedAt || ""),
    workdir: String(t.workdir || ""),
    kind: t.kind === "team" ? "team" : "project",
    exitCode: t.exitCode ?? null,
    agent: String(t.agent || ""),
    hub: t.hub || hub,
    receipt: clipBytes(receipt),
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
  const title = Array.from(payload.title || payload.project).slice(0, 40).join("")
  const summary = Array.from(payload.receipt.trim()).slice(0, 200).join("")
  const truncated = Array.from(payload.receipt.trim()).length > 200
  const body =
    `---\n` +
    `id: ${id}\n` +
    `date: ${dateText}\n` +
    `machine: ${machine}\n` +
    `project: ${slug(payload.project, "unknown")}\n` +
    `task: ${yamlString(title)}\n` +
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

    mkdirSync(join(MEM_DIR, "inbox"), { recursive: true })
    mkdirSync(join(MEM_DIR, "events"), { recursive: true })
    writeFileSync(join(MEM_DIR, "inbox", `${id}.md`), payload.receipt, "utf8")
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
