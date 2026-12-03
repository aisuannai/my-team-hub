// 团队记忆库的只读读取层 + 唯一写操作（拍板入库）。
//
// 面板数据由插件后端直读记忆库文件，不进任何会话上下文：
// 这是「人看的窗口」，与会话里的读写纪律（events/inbox 只由脚本写）不冲突。
//
// 契约：
//   - 除 approveDraft（移文件 + git commit）外全部只读；
//   - 零新增依赖（node:fs / node:path / node:child_process）；
//   - 路径全部限制在记忆库目录内。
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"

const MAX_BODY_LINES = 150
const MAX_BODY_BYTES = 48 * 1024
const MAX_SEARCH_LIMIT = 20
const SCAN_DIRS = ["events", "projects", "digest"]
const SKIP_FILES = new Set(["_TEMPLATE.md", ".gitkeep", ".DS_Store"])
const STATS_REL = "stats/recall-hits.jsonl"
const STATS_MAX_BYTES = 8 * 1024 * 1024

type Card = { fm: string; body: string }
type HitStat = { count: number; last: string }

/**
 * 读召回统计（只读）：一行一张被带上的卡。
 * 容忍半行/坏行；文件超过 8MB 只读最后 8MB，保证面板不会被统计文件拖慢。
 */
function recallHits(root: string): Map<string, HitStat> {
  const out = new Map<string, HitStat>()
  const full = join(root, STATS_REL)
  let text = ""
  try {
    const size = statSync(full).size
    if (size > STATS_MAX_BYTES) {
      const buf = readFileSync(full)
      text = buf.subarray(Math.max(0, buf.length - STATS_MAX_BYTES)).toString("utf8")
      text = text.slice(text.indexOf("\n") + 1)
    } else {
      text = readFileSync(full, "utf8")
    }
  } catch {
    return out
  }
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try {
      const row = JSON.parse(s)
      const path = String(row?.path || "").replace(/\\/g, "/").replace(/^\.\//, "")
      if (!path) continue
      const ts = String(row?.ts || "")
      const cur = out.get(path)
      if (!cur) out.set(path, { count: 1, last: ts })
      else {
        cur.count += 1
        if (ts > cur.last) cur.last = ts
      }
    } catch {}
  }
  return out
}

function splitCard(text: string): Card {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { fm: "", body: text }
  return { fm: m[1], body: text.slice(m[0].length) }
}

function field(fm: string, key: string): string {
  const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  return m ? m[1].trim().replace(/^"(.*)"$/, "$1") : ""
}

/** 取 `## 标题` 段落正文（到下一个 `## ` 为止）。 */
function section(body: string, heading: string): string {
  const lines = body.split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^##\\s*${heading}\\s*$`).test(l.trim()))
  if (start < 0) return ""
  const out: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) break
    out.push(lines[i])
  }
  return out.join("\n")
}

function bullets(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, ""))
}

function clip(text: string, max = 120): string {
  const chars = Array.from(String(text || "").replace(/\s+/g, " ").trim())
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("")
}

function clipLines(text: string, maxLines = MAX_BODY_LINES, maxBytes = MAX_BODY_BYTES): string {
  let out = text.split(/\r?\n/).slice(0, maxLines).join("\n")
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    out = Buffer.from(out, "utf8").subarray(0, maxBytes).toString("utf8")
  }
  return out
}

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

export function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

function listFiles(dir: string, ext = ".md"): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(ext) && !SKIP_FILES.has(name))
      .sort()
  } catch {
    return []
  }
}

/** 记忆库内相对路径 → 绝对路径；越界或不存在返回 null。 */
function safePath(root: string, rel: string): string | null {
  const full = resolve(root, String(rel || ""))
  const base = resolve(root)
  if (full !== base && !full.startsWith(base + sep)) return null
  try {
    if (!statSync(full).isFile()) return null
  } catch {
    return null
  }
  return full
}

function relOf(root: string, full: string): string {
  return relative(root, full).replace(/\\/g, "/")
}

// —— ① 今日流水 ——

function digestRows(root: string, today: string): any[] | null {
  const text = readText(join(root, "digest", `${today.slice(0, 7)}.md`))
  if (!text) return null
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => l.trim() === `## ${today}`)
  if (start < 0) return null
  const rows: any[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (/^##\s+/.test(line)) break
    if (!line.startsWith("- ")) continue
    const parts = line
      .slice(2)
      .split("·")
      .map((s) => s.trim())
    if (parts.length < 3) continue
    const state = parts.length >= 4 ? parts[parts.length - 1] : ""
    const rest = parts.length >= 4 ? parts.slice(2, -1) : parts.slice(2)
    rows.push({ time: parts[0], project: parts[1], text: rest.join(" · "), state, source: "digest" })
  }
  return rows.length ? rows : null
}

function eventRows(root: string, today: string): any[] {
  const rows: any[] = []
  for (const name of listFiles(join(root, "events"))) {
    const text = readText(join(root, "events", name))
    const { fm } = splitCard(text)
    const date = field(fm, "date")
    if (!date.startsWith(today)) continue
    rows.push({
      time: date.slice(11, 16).replace(":", "") || "--",
      project: field(fm, "project") || name.replace(/\.md$/, ""),
      text: field(fm, "task") || "(无标题)",
      state: field(fm, "state"),
      source: "events",
    })
  }
  rows.sort((a, b) => String(a.time).localeCompare(String(b.time)))
  return rows
}

function dayCounts(rows: any[]) {
  const counts = { total: rows.length, succeeded: 0, failed: 0, suspect: 0 }
  for (const r of rows) {
    if (r.state === "succeeded") counts.succeeded += 1
    else if (r.state === "failed") counts.failed += 1
    else counts.suspect += 1
  }
  return counts
}

// —— ② 项目活页 ——

function projectCards(root: string, hitStats: Map<string, HitStat>): any[] {
  const out: any[] = []
  const dir = join(root, "projects")
  for (const name of listFiles(dir)) {
    const full = join(dir, name)
    const text = readText(full)
    const { fm, body } = splitCard(text)
    const leftoverLines = bullets(section(body, "遗留"))
    const open = leftoverLines.filter((l) => /^\[open\]/i.test(l)).length
    const done = leftoverLines.filter((l) => /^\[done\]/i.test(l)).length
    const pits = bullets(section(body, "坑与注意")).length
    const progress = section(body, "最近进展")
    const dates = Array.from(progress.matchAll(/(\d{4}-\d{2}-\d{2})/g)).map((m) => m[1])
    const goal = bullets(section(body, "当前目标"))[0] || ""
    const rel = relOf(root, full)
    const hit = hitStats.get(rel)
    out.push({
      hits: hit?.count || 0,
      lastHit: hit?.last || "",
      name: field(fm, "project") || name.replace(/\.md$/, ""),
      status: field(fm, "status"),
      updated: field(fm, "updated"),
      open,
      done,
      pits,
      lastEvent: dates.length ? dates.sort().slice(-1)[0] : "",
      goal: clip(goal, 100),
      path: relOf(root, full),
      body: clipLines(body.trim()),
      lines: body.trim().split(/\r?\n/).length,
    })
  }
  out.sort((a, b) => String(b.lastEvent || b.updated).localeCompare(String(a.lastEvent || a.updated)))
  return out
}

// —— ③ 拍板待办 ——

export function drafts(root: string): any[] {
  const dir = join(root, "inbox", "drafts")
  const out: any[] = []
  for (const name of listFiles(dir)) {
    const full = join(dir, name)
    const text = readText(full)
    const { fm, body } = splitCard(text)
    const heading = (body.match(/^#\s+(.+)$/m) || [])[1] || name.replace(/\.md$/, "")
    const points = bullets(section(body, "主张"))
    out.push({
      name,
      title: heading.trim(),
      date: field(fm, "date"),
      project: field(fm, "project"),
      status: field(fm, "status") || "draft",
      points: points.slice(0, 2).map((p) => clip(p, 140)),
      path: relOf(root, full),
      excerpt: clip(body.replace(/^#.*$/gm, ""), 200),
    })
  }
  out.sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.name.localeCompare(b.name))
  return out
}

// —— ⑤ 存疑区 ——

function suspectCards(root: string): any[] {
  const out: any[] = []
  for (const name of listFiles(join(root, "events"))) {
    const full = join(root, "events", name)
    const text = readText(full)
    const { fm, body } = splitCard(text)
    const state = field(fm, "state")
    const verified = field(fm, "verified")
    const source = field(fm, "source")
    if (source.startsWith("import:")) continue
    const unverifiedState = state === "unverified" || state === "unknown"
    const dispatchUnverified = source.startsWith("dispatch:") && verified === "false"
    if (!unverifiedState && !dispatchUnverified) continue
    out.push({
      id: field(fm, "id") || name.replace(/\.md$/, ""),
      title: field(fm, "task") || "(无标题)",
      project: field(fm, "project"),
      state: state || "unknown",
      verified: verified || "",
      date: field(fm, "date"),
      reason: unverifiedState ? `state: ${state || "unknown"}` : "dispatch 自动记账，未人工核验",
      path: relOf(root, full),
      excerpt: clip(body, 160),
    })
  }
  out.sort((a, b) => String(b.date).localeCompare(String(a.date)))
  return out
}

// —— 汇总 ——

export async function overview(root: string): Promise<any> {
  const configured = Boolean(root)
  if (!configured) return { configured: false, exists: false }
  const exists = existsSync(root)
  if (!exists) return { configured: true, exists: false, dir: root }

  const today = localDate()
  const events = listFiles(join(root, "events")).length
  const hitStats = recallHits(root)
  const projectList = projectCards(root, hitStats)
  const draftList = drafts(root)
  const suspect = suspectCards(root)
  const digest = digestRows(root, today)
  const rows = digest ?? eventRows(root, today)
  const known = new Set(projectList.map((p) => p.name))

  return {
    configured: true,
    exists: true,
    dir: root,
    today,
    empty: events === 0 && projectList.length === 0 && draftList.length === 0,
    counts: { events, projects: projectList.length, drafts: draftList.length, suspect: suspect.length },
    todayRows: rows,
    todayFrom: digest ? "digest" : "events",
    todayCounts: dayCounts(rows),
    projects: projectList,
    projectNames: Array.from(known),
    drafts: draftList,
    suspect: suspect.slice(0, 50),
    suspectTotal: suspect.length,
    recallStats: {
      cards: hitStats.size,
      hits: Array.from(hitStats.values()).reduce((n, x) => n + x.count, 0),
      updatedAt: Array.from(hitStats.values()).reduce((last, x) => (x.last > last ? x.last : last), ""),
    },
  }
}

export async function readCard(root: string, rel: string): Promise<any> {
  const full = safePath(root, rel)
  if (!full) return { ok: false, error: "路径不在记忆库内，或文件不存在" }
  const text = readText(full)
  if (!text) return { ok: false, error: "文件为空或不可读" }
  const { fm, body } = splitCard(text)
  const title =
    field(fm, "task") ||
    field(fm, "project") ||
    (body.match(/^#\s+(.+)$/m) || [])[1] ||
    rel
  return {
    ok: true,
    path: relOf(root, full),
    title: String(title).trim(),
    meta: {
      project: field(fm, "project"),
      date: field(fm, "date"),
      state: field(fm, "state"),
      type: field(fm, "type"),
      verified: field(fm, "verified"),
      source: field(fm, "source"),
    },
    body: clipLines(body.trim(), 400, 160 * 1024),
  }
}

// —— ④ 搜索（对齐 query.mjs 打分：task 8 / frontmatter 2 / leftovers 2 / 正文 1）——

function hitsIn(text: string, needle: string): number {
  if (!needle) return 0
  const h = String(text).toLowerCase()
  const n = String(needle).toLowerCase()
  let count = 0
  let at = 0
  while ((at = h.indexOf(n, at)) >= 0) {
    count += 1
    at += n.length
  }
  return count
}

/**
 * 把用户敲的一个关键词拆成可匹配的变体：
 * - 原词保留；
 * - 中英混写/中文连写补「中文二字 + ASCII 片段」，
 *   解决 “basedata打包失败” 这种无空格写法匹配不到 “basedata-manager 打包失败”。
 * 打分时变体求和（去重），命中越多越靠前。
 */
function queryVariants(keyword: string): string[] {
  const k = String(keyword || "").trim().toLowerCase()
  if (!k) return []
  const out = new Set<string>([k])
  for (const run of k.match(/[a-z0-9][a-z0-9._-]*/g) || []) {
    if (run.length >= 3) out.add(run.replace(/[._-]+$/, ""))
  }
  for (const run of k.match(/[\u4e00-\u9fff]+/g) || []) {
    const chars = Array.from(run)
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1])
  }
  return [...out]
}

function walk(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (name === "archive" || name === "drafts") continue
    const full = join(dir, name)
    try {
      if (statSync(full).isDirectory()) walk(root, full, out)
      else if (name.endsWith(".md") && !SKIP_FILES.has(name)) out.push(full)
    } catch {}
  }
}

export async function search(root: string, query: string, limit = 5): Promise<any> {
  const keywords = String(query || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const top = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number(limit) || 5))
  if (!keywords.length) return { query, hits: [], scanned: 0, total: 0 }
  const variants = keywords.map(queryVariants)

  const files: string[] = []
  for (const dir of SCAN_DIRS) walk(root, join(root, dir), files)
  const hitStats = recallHits(root)

  const scored: any[] = []
  for (const full of files) {
    const text = readText(full)
    if (!text) continue
    const { fm, body } = splitCard(text)
    const task = field(fm, "task") || field(fm, "title") || ""
    const leftovers = field(fm, "leftovers")
    let score = 0
    let matched = 0
    for (let ki = 0; ki < keywords.length; ki += 1) {
      let local = 0
      for (const v of variants[ki]) {
        local += hitsIn(task, v) * 8 + hitsIn(fm, v) * 2 + hitsIn(leftovers, v) * 2 + hitsIn(body, v) * 1
      }
      if (local > 0) {
        matched += 1
        score += local
      }
    }
    if (!matched) continue
    score += matched * 2
    if (matched === keywords.length) score += 5

    const excerpt: string[] = []
    for (const line of body.split(/\r?\n/)) {
      const low = line.toLowerCase()
      if (!variants.some((vs) => vs.some((v) => v && low.includes(v)))) continue
      const t = line.trim()
      if (!t) continue
      excerpt.push(clip(t, 140))
      if (excerpt.length >= 2) break
    }

    const rel = relOf(root, full)
    scored.push({
      path: rel,
      hits: hitStats.get(rel)?.count || 0,
      title: task || (body.match(/^#\s+(.+)$/m) || [])[1] || rel,
      project: field(fm, "project") || full.split(/[\\/]/).pop()!.replace(/\.md$/, ""),
      date: field(fm, "date"),
      state: field(fm, "state"),
      type: field(fm, "type"),
      score,
      excerpt,
    })
  }
  scored.sort((a, b) => b.score - a.score || String(b.date).localeCompare(String(a.date)))
  return { query, scanned: files.length, total: scored.length, hits: scored.slice(0, top) }
}

// —— 唯一写操作：拍板入库 ——

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        done({ ok: !err, out: String(stdout || "").trim(), err: String(stderr || err || "").trim() })
      },
    )
  })
}

export async function approveDraft(root: string, name: string): Promise<any> {
  const file = String(name || "").trim()
  if (!/^[^/\\]+\.md$/.test(file)) return { ok: false, error: "草稿名不合法（只接受 inbox/drafts 下的 .md 文件名）" }
  const draftsDir = join(root, "inbox", "drafts")
  const source = join(draftsDir, file)
  if (!existsSync(source)) return { ok: false, error: `草稿不存在：${file}` }
  if (!existsSync(join(root, ".git"))) return { ok: false, error: "记忆库不是 git 仓库，无法 commit" }

  const targetDir = join(root, "decisions")
  const target = join(targetDir, file)
  if (existsSync(target)) return { ok: false, error: `decisions/ 里已有同名文件：${file}` }

  const fromRel = `inbox/drafts/${file}`
  const toRel = `decisions/${file}`
  const message = `decision: ${file.replace(/\.md$/, "")} by 主人面板确认`

  try {
    mkdirSync(targetDir, { recursive: true })
    renameSync(source, target)
  } catch (e) {
    return { ok: false, error: `移动文件失败：${String(e)}` }
  }

  const add = await git(root, ["add", "-A", "--", fromRel, toRel])
  if (!add.ok) {
    await rollback(root, target, source)
    return { ok: false, error: `git add 失败：${add.err}` }
  }

  const commit = await git(root, ["commit", "-m", message, "--", fromRel, toRel])
  if (!commit.ok) {
    await git(root, ["reset", "--", fromRel, toRel])
    await rollback(root, target, source)
    return { ok: false, error: `git commit 失败：${commit.err || commit.out}` }
  }

  const rev = await git(root, ["log", "-1", "--format=%h", "--", toRel])
  return {
    ok: true,
    name: file,
    from: fromRel,
    to: toRel,
    message,
    commit: rev.ok ? rev.out.split(/\r?\n/)[0] : "",
  }
}

async function rollback(root: string, target: string, source: string): Promise<void> {
  try {
    renameSync(target, source)
  } catch {}
  await git(root, ["reset", "--", relative(root, target).replace(/\\/g, "/")])
}
