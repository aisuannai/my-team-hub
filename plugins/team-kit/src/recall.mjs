// 装备式召回 v1（零依赖，纯 Node ESM，只读）
//
// 派单前在插件 / CLI 进程内读记忆库文件，拼一段「记忆提醒」附到简报末尾：
//   - 不进 hub 自身会话上下文；
//   - 召回范围：loadouts/ 装备表、decisions/、playbooks/ 标题与 frontmatter、
//     projects/<项目>.md 的「坑与注意」、最近 7 天 events/ 摘要；
//   - inbox/（含 drafts）一律不碰：没拍板的不能当指令；
//   - 先目录 / frontmatter / 标题级筛选，命中才读正文，不做全库扫描；
//   - 三重封顶写死：3 张卡、500 字、2000ms；超时或异常静默返回空提醒，
//     调用方（派单）绝不因此失败。
//
// 这是「增值」不是「依赖」：任何异常都只意味着这次没有记忆提醒。
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"

export const RECALL_LIMITS = Object.freeze({ maxCards: 3, maxChars: 500, timeoutMs: 2000 })
// 工具版（worker 途中主动查询）：卡片上限放到 10、字数放宽到 1500；超时仍是 2 秒。
export const RECALL_TOOL_LIMITS = Object.freeze({ maxCards: 3, maxChars: 1500, timeoutMs: 2000 })
export const RECALL_HINT = '途中需要更多旧账：跑 team-recall "<关键词>"（结果用前请核实）'
export const RECALL_HEADER = "【记忆提醒】以下来自团队记忆库，用前请核实："
export const RECALL_DEFAULTS = Object.freeze({ judge: "off" })

function intIn(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** 解析本次召回的预算；工具版传 maxCards / maxChars，派单版用默认值。 */
export function resolveRecallBudget(input = {}) {
  return {
    maxCards: intIn(input.maxCards, 1, 10, RECALL_LIMITS.maxCards),
    maxChars: intIn(input.maxChars, 100, 2000, RECALL_LIMITS.maxChars),
    timeoutMs: intIn(input.timeoutMs, 100, 10_000, RECALL_LIMITS.timeoutMs),
  }
}

const SKIP_FILES = new Set(["_TEMPLATE.md", ".gitkeep", ".DS_Store"])
const HEAD_BYTES = 8192
const EVENT_DAYS = 7

// 中文二字切分的停用词：这些二字组合出现频率高、区分度低，命中它们不算相关。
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
const EN_STOP = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "task", "please", "add",
  "fix", "update", "file", "code", "you", "your", "our", "are", "was", "were", "will",
  "can", "not", "use", "all", "any", "new", "old", "one", "two", "how", "what", "when",
  "where", "which", "who", "why", "then", "than", "but", "also", "just", "only", "more",
])

// —— 基础工具 ——

function clip(text, max = 100) {
  const chars = Array.from(String(text || "").replace(/\s+/g, " ").trim())
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("")
}

function toPosix(p) {
  return String(p || "").replace(/\\/g, "/")
}

function lower(s) {
  return String(s || "").toLowerCase()
}

/** 只读文件前 N 字节：标题 / frontmatter 筛选够用，避免为了筛选读整个正文。 */
function readHead(path, maxBytes = HEAD_BYTES) {
  let fd = -1
  try {
    fd = openSync(path, "r")
    const buf = Buffer.alloc(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, n).toString("utf8")
  } catch {
    return ""
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

function readAll(path) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

function listMarkdown(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md") && !SKIP_FILES.has(name) && !name.startsWith("."))
      .sort()
  } catch {
    return []
  }
}

function splitCard(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { fm: "", body: String(text || "") }
  return { fm: m[1], body: text.slice(m[0].length) }
}

function fmField(fm, key) {
  const m = String(fm || "").match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  if (!m) return ""
  return m[1]
    .trim()
    .replace(/^["'](.*)["']$/, "$1")
    .replace(/\s+#.*$/, "")
}

function fmList(fm, key) {
  const raw = fmField(fm, key)
  if (!raw) return []
  const inner = raw.replace(/^\[(.*)\]$/, "$1")
  return inner
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
}

function section(body, heading) {
  const lines = String(body || "").split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^##\\s*${heading}\\s*$`).test(l.trim()))
  if (start < 0) return ""
  const out = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) break
    out.push(lines[i])
  }
  return out.join("\n")
}

function bullets(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, "").trim())
}

function headingOf(body, fallback) {
  const m = String(body || "").match(/^#\s+(.+)$/m)
  return m ? m[1].trim() : fallback
}

/** 摘要去掉行尾的证据路径括注，省字数。 */
function stripEvidence(line) {
  return String(line || "")
    .replace(/（\s*`[^`]*`\s*）\s*$/, "")
    .replace(/\(\s*`[^`]*`\s*\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** 记忆库内相对路径 → 绝对路径；越界返回 null。 */
function inside(root, rel) {
  const full = resolve(root, toPosix(rel))
  const base = resolve(root)
  if (full !== base && !full.startsWith(base + sep)) return null
  try {
    if (!statSync(full).isFile()) return null
  } catch {
    return null
  }
  return full
}

// —— 分词与匹配 ——

function tokenize(text) {
  const tokens = new Set()
  const s = lower(text)
  for (const m of s.matchAll(/[a-z0-9][a-z0-9._-]*/g)) {
    const w = m[0].replace(/[._-]+$/, "")
    if (!w) continue
    if (/^\d+$/.test(w)) {
      if (w.length >= 3) tokens.add(w)
      continue
    }
    if (w.length >= 2 && !EN_STOP.has(w)) tokens.add(w)
  }
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    const chars = Array.from(run)
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bigram = chars[i] + chars[i + 1]
      if (!CN_STOP.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

function hasToken(haystack, token) {
  if (!token) return false
  const h = lower(haystack)
  if (!/^[a-z0-9._-]+$/.test(token)) return h.includes(token)
  let at = h.indexOf(token)
  while (at >= 0) {
    const before = at === 0 ? "" : h[at - 1]
    const after = h[at + token.length] || ""
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true
    at = h.indexOf(token, at + 1)
  }
  return false
}

function countMatches(text, tokens) {
  const hits = []
  for (const token of tokens) {
    if (hasToken(text, token)) hits.push(token)
  }
  return hits
}

function textScore(text, tokens) {
  const hits = countMatches(text, tokens)
  return { score: hits.length * 2, hits }
}

// —— 候选卡片 ——

function cardSummary(root, rel, fallback) {
  const full = inside(root, rel)
  if (!full) return fallback || rel
  const text = readAll(full)
  const { fm, body } = splitCard(text)
  if (toPosix(rel).startsWith("projects/")) {
    const goal = bullets(section(body, "当前目标"))[0] || ""
    const pitCount = bullets(section(body, "坑与注意")).length
    const name = fmField(fm, "project") || basename(rel, ".md")
    const head = goal ? stripEvidence(goal) : `${name} 项目活页`
    return clip(pitCount ? `${head}（坑与注意 ${pitCount} 条）` : head, 110)
  }
  const title = fmField(fm, "task") || fmField(fm, "title") || headingOf(body, basename(rel, ".md"))
  if (toPosix(rel).startsWith("decisions/")) {
    const point = bullets(section(body, "主张"))[0] || bullets(body)[0] || ""
    return clip(point ? `${title}：${stripEvidence(point)}` : title, 110)
  }
  return clip(stripEvidence(title), 110)
}

function parseLoadoutEntries(text) {
  const body = String(text || "").replace(/<!--[\s\S]*?-->/g, "")
  const out = []
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim()
    if (!/^[-*]\s+/.test(line)) continue
    const item = line.replace(/^[-*]\s+/, "")
    const m = item.match(/^`([^`]+)`\s*(?:[—–|:：-]{1,2}\s*(.*))?$/) ||
      item.match(/^(\S+\.md)\s*(?:[—–|:：-]{1,2}\s*(.*))?$/)
    if (!m) continue
    const rel = toPosix(m[1]).replace(/^\.\//, "")
    const why = stripEvidence(m[2] || "")
    out.push({ rel, why })
  }
  return out
}

function loadoutMatches(fm, fileName, projects, bot) {
  const base = lower(basename(fileName, ".md"))
  // 团队派单时 projects 是成员项目清单：任一成员命中即算命中（v2-A3）。
  const projectKeys = (Array.isArray(projects) ? projects : [projects]).map(lower).filter(Boolean)
  const botKey = lower(bot)
  const botShort = botKey.includes("/") ? botKey.split("/").pop() : botKey
  const fmProjects = fmList(fm, "projects").map(lower)
  const fmBots = fmList(fm, "bots").map(lower)
  if (projectKeys.includes(base)) return true
  if (botKey && base === botKey) return true
  if (botShort && base === botShort) return true
  if (projectKeys.some((p) => fmProjects.includes(p))) return true
  if (botKey && fmBots.includes(botKey)) return true
  if (botShort && fmBots.includes(botShort)) return true
  return false
}

// —— 召回主流程 ——

function collect(root, input, deadline, degraded, budget) {
  const project = String(input.project || "").trim()
  // projects：团队派单时的成员项目清单（与 project 并列参与匹配；v2-A3）。
  const memberProjects = Array.isArray(input.projects)
    ? input.projects.map((p) => String(p || "").trim()).filter(Boolean)
    : []
  const projectKeys = [...new Set([project, ...memberProjects].filter(Boolean))]
  const projectKeySet = new Set(projectKeys.map(lower))
  const bot = String(input.bot || "").trim()
  const text = String(input.text || "")
  const baseTokens = tokenize(text)
  // 项目名 / bot 名只当加权信号，不单独触发命中，避免“派给谁就塞谁的整页”。
  const exclude = new Set([...projectKeys.flatMap((p) => [...tokenize(p)]), ...tokenize(bot)])
  const tokens = new Set([...baseTokens].filter((t) => !exclude.has(t)))

  const cards = []
  const loadoutCards = []

  const guard = () => {
    if (Date.now() > deadline) throw new Error("recall timeout")
  }

  // ① 装备表：必带，优先级最高
  const loadoutDir = join(root, "loadouts")
  for (const name of listMarkdown(loadoutDir)) {
    guard()
    if (name.startsWith("_")) continue
    const full = join(loadoutDir, name)
    const head = readHead(full)
    const { fm } = splitCard(head)
    if (!loadoutMatches(fm, name, projectKeys, bot)) continue
    for (const entry of parseLoadoutEntries(readAll(full))) {
      guard()
      const target = inside(root, entry.rel)
      if (!target) continue
      loadoutCards.push({
        path: toPosix(entry.rel),
        summary: cardSummary(root, entry.rel, entry.why),
        why: entry.why,
        source: "loadout",
        mandatory: true,
        score: 10_000,
      })
    }
  }

  // ② decisions/：项目相关直接入候选；其余在标题 / frontmatter 级命中才读正文
  const decisionsDir = join(root, "decisions")
  for (const name of listMarkdown(decisionsDir)) {
    guard()
    const full = join(decisionsDir, name)
    const head = readHead(full)
    const { fm } = splitCard(head)
    const title = fmField(fm, "title") || headingOf(splitCard(head).body, basename(name, ".md"))
    const cardProject = fmField(fm, "project")
    const sameProject = projectKeys.some((p) => lower(cardProject) === lower(p))
    const hit = textScore(`${title}\n${fm}`, tokens)
    if (!sameProject && hit.score < 2) continue
    cards.push({
      path: toPosix(relative(root, full)),
      summary: cardSummary(root, toPosix(relative(root, full)), title),
      source: "decision",
      mandatory: false,
      score: sameProject ? 20 + hit.score : hit.score,
      date: fmField(fm, "date"),
    })
  }

  // ③ playbooks/：只看标题与 frontmatter，命中才收（不读正文）
  const playbooksDir = join(root, "playbooks")
  for (const name of listMarkdown(playbooksDir)) {
    guard()
    const full = join(playbooksDir, name)
    const head = readHead(full)
    const { fm, body } = splitCard(head)
    const title = fmField(fm, "title") || headingOf(body, basename(name, ".md"))
    const hit = textScore(`${title}\n${fm}`, tokens)
    if (hit.score < 2) continue
    cards.push({
      path: toPosix(relative(root, full)),
      summary: clip(stripEvidence(title), 110),
      source: "playbook",
      mandatory: false,
      score: hit.score,
    })
  }

  // ④ 目标项目活页的「坑与注意」：只读目标项目页，逐条匹配。
  //    团队派单时 projectKeys 含团队名 + 全部成员项目，成员项目的坑卡都会进入候选（v2-A3）。
  for (const targetProject of projectKeys) {
    const slug = toPosix(targetProject).replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "")
    const rel = `projects/${slug}.md`
    const full = inside(root, rel)
    if (!full) continue
    guard()
    const textAll = readAll(full)
    const { fm, body } = splitCard(textAll)
    const pits = bullets(section(body, "坑与注意"))
    for (const pit of pits) {
      guard()
      const clean = stripEvidence(pit)
      const hit = textScore(clean, tokens)
      if (hit.score < 2) continue
      cards.push({
        path: rel,
        summary: clip(clean, 120),
        source: "project-pit",
        mandatory: false,
        score: hit.score + 4, // 项目活页命中比泛泛的 event 更值钱
        date: fmField(fm, "updated"),
      })
    }
  }

  // ⑤ 最近 7 天 events/：先按文件名日期筛，再读 head 的 frontmatter/task
  const eventsDir = join(root, "events")
  const cutoff = new Date(Date.now() - (EVENT_DAYS - 1) * 86_400_000)
  const pad = (n) => String(n).padStart(2, "0")
  const cutoffStamp = `${cutoff.getFullYear()}-${pad(cutoff.getMonth() + 1)}-${pad(cutoff.getDate())}`
  for (const name of listMarkdown(eventsDir)) {
    guard()
    const dateMatch = name.match(/^(\d{4}-\d{2}-\d{2})/)
    if (!dateMatch || dateMatch[1] < cutoffStamp) continue
    const full = join(eventsDir, name)
    const head = readHead(full)
    const { fm } = splitCard(head)
    const task = fmField(fm, "task") || fmField(fm, "title")
    if (!task) continue
    const eventProject = fmField(fm, "project")
    if (projectKeys.length && eventProject && !projectKeySet.has(lower(eventProject))) continue
    const hit = textScore(task, tokens)
    if (hit.score < 2) continue
    cards.push({
      path: toPosix(relative(root, full)),
      summary: `${dateMatch[1].slice(5)} ${clip(stripEvidence(task), 90)}`,
      source: "event",
      mandatory: false,
      score: hit.score,
      date: fmField(fm, "date") || dateMatch[1],
    })
  }

  // ⑤b 历史回补：跨周的旧账不能因为过了 7 天就永远召回不到（ex: 11-25 的 basedata 打包失败）。
  //     总是补扫更早的 events 标题（最近的旧卡优先，最多 500 个），同分时让近期卡排前面。
  {
    const historyMin = tokens.size <= 1 ? 2 : 4 // 单关键词查询放宽；多关键词要求至少命中两个
    const oldNames = listMarkdown(eventsDir)
      .filter((name) => {
        const m = name.match(/^(\d{4}-\d{2}-\d{2})/)
        return m && m[1] < cutoffStamp
      })
      .reverse() // 文件名升序 → 反转后从最近的旧卡开始
      .slice(0, 500)
    for (const name of oldNames) {
      guard()
      const dateMatch = name.match(/^(\d{4}-\d{2}-\d{2})/)
      const full = join(eventsDir, name)
      const head = readHead(full)
      const { fm } = splitCard(head)
      const task = fmField(fm, "task") || fmField(fm, "title")
      if (!task) continue
      const eventProject = fmField(fm, "project")
      if (projectKeys.length && eventProject && !projectKeySet.has(lower(eventProject))) continue
      const hit = textScore(task, tokens)
      if (hit.score < historyMin) continue
      cards.push({
        path: toPosix(relative(root, full)),
        summary: `${dateMatch[1].slice(5)} ${clip(stripEvidence(task), 90)}`,
        source: "event-history",
        mandatory: false,
        score: hit.score - 1,
        date: fmField(fm, "date") || dateMatch[1],
      })
    }
  }

  const all = [...loadoutCards, ...cards]
  const seen = new Set()
  const deduped = []
  for (const card of all) {
    const key = `${card.path}\u0000${card.summary}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(card)
  }
  deduped.sort(
    (a, b) =>
      Number(b.mandatory) - Number(a.mandatory) ||
      b.score - a.score ||
      String(b.date || "").localeCompare(String(a.date || "")) ||
      a.path.localeCompare(b.path),
  )

  if (deduped.length > budget.maxCards) degraded.add(`cards:${budget.maxCards}`)
  return deduped
}

/** judge 钩子位：将来接便宜模型判断“值不值得提”；v1 恒等，零 LLM 成本。 */
export function judgeCandidates(cards) {
  return cards
}

/** 收集 + 排序（同步、只读）。buildRecallBlock / buildRecallBlockAsync 共用。 */
function prepare(memDir, input) {
  const started = Date.now()
  const budget = resolveRecallBudget(input)
  const hint = input.hint === true ? `\n${RECALL_HINT}` : ""
  const result = {
    markdown: "",
    header: RECALL_HEADER,
    cards: [],
    candidates: 0,
    elapsedMs: 0,
    degraded: [],
    budget,
    judge: String(input.judge || RECALL_DEFAULTS.judge),
  }
  const degraded = new Set()
  if (!memDir) return { failed: true, result, ranked: [], budget, hint, degraded, root: "", started }
  const root = resolve(String(memDir))
  if (!existsSync(root)) return { failed: true, result, ranked: [], budget, hint, degraded, root, started }

  let ranked = []
  try {
    ranked = collect(root, input, started + budget.timeoutMs, degraded, budget)
  } catch (e) {
    result.elapsedMs = Date.now() - started
    if (String(e?.message || e).includes("timeout")) degraded.add(`timeout:${budget.timeoutMs}`)
    result.degraded = [...degraded]
    return { failed: true, result, ranked: [], budget, hint, degraded, root, started }
  }
  result.candidates = ranked.length
  return { failed: false, result, ranked, budget, hint, degraded, root, started }
}

/** 截断 + 组装成「记忆提醒」文本（预算 3 张 / 500 字）。 */
function finalize(p, ranked) {
  const { result, budget, hint, degraded, started } = p
  const picked = ranked.slice(0, budget.maxCards)
  let rows = picked.map((c) => ({ summary: c.summary, path: c.path, card: c }))
  const build = () =>
    RECALL_HEADER + "\n" + rows.map((r) => `- ${r.summary} — ${r.path}`).join("\n") + hint

  // 字数封顶：先截最后一条摘要，实在放不下再丢卡；提示行计入同一封顶。
  while (rows.length && build().length > budget.maxChars) {
    degraded.add(`chars:${budget.maxChars}`)
    const last = rows[rows.length - 1]
    const head = RECALL_HEADER + "\n" + rows.slice(0, -1).map((r) => `- ${r.summary} — ${r.path}`).join("\n")
    const prefix = (rows.length > 1 ? head + "\n" : head).length + hint.length
    const room = budget.maxChars - prefix - 2 - 3 - last.path.length
    if (room >= 16) {
      last.summary = clip(last.summary, room - 1)
      last.card.summary = last.summary
      break
    }
    rows.pop()
  }

  if (!rows.length) {
    result.elapsedMs = Date.now() - started
    result.degraded = [...degraded]
    return result
  }

  result.markdown = build()
  result.cards = rows.map((r) => ({
    path: r.card.path,
    summary: r.card.summary,
    source: r.card.source,
    mandatory: r.card.mandatory,
    score: r.card.score,
  }))
  result.elapsedMs = Date.now() - started
  result.degraded = [...degraded]
  return result
}

export function buildRecallBlock(memDir, input = {}) {
  const p = prepare(memDir, input)
  if (p.failed) return p.result
  let ranked = p.ranked
  // judge 钩子：默认 off；同步版只做恒等（真正的模型重排走 buildRecallBlockAsync）。
  if (p.result.judge !== "off") {
    try {
      ranked = judgeCandidates(ranked, { memDir: p.root, input })
    } catch {
      p.degraded.add("judge:error")
    }
  }
  return finalize(p, ranked)
}

/**
 * 异步版：可选小模型重排（input.judgeFn 由调用方注入，保证 recall.mjs 本身零依赖）。
 * judgeFn(cards, { memDir, input }) → 重排后的 cards（原数组的子集/全量，顺序即优先级）。
 * 超时/异常一律降级为关键词原序，绝不阻断召回。
 */
export async function buildRecallBlockAsync(memDir, input = {}) {
  const p = prepare(memDir, input)
  if (p.failed) return p.result
  let ranked = p.ranked
  const judgeFn = typeof input.judgeFn === "function" ? input.judgeFn : null
  if (judgeFn && String(input.judge || "off") !== "off") {
    const timeoutMs = intIn(input.judgeTimeoutMs, 100, 10_000, 1500)
    let timer = null
    try {
      const judged = await Promise.race([
        judgeFn(ranked, { memDir: p.root, input }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("judge timeout")), timeoutMs)
        }),
      ])
      if (Array.isArray(judged) && judged.length) ranked = judged
    } catch {
      p.degraded.add("judge:error")
    } finally {
      if (timer) clearTimeout(timer)
    }
  } else if (p.result.judge !== "off") {
    try {
      ranked = judgeCandidates(ranked, { memDir: p.root, input })
    } catch {
      p.degraded.add("judge:error")
    }
  }
  return finalize(p, ranked)
}

/**
 * OpenAI 兼容的轻量重排器（/v1/chat/completions）。故意不做成默认：
 * 模型不可用/超时/地区封锁时，调用方必须能退回纯关键词顺序。
 * opts: { url, model, keyEnv, maxCandidates }
 */
export function makeHttpJudge(opts = {}) {
  const url = String(opts.url || "").trim()
  const model = String(opts.model || "").trim()
  const maxCandidates = intIn(opts.maxCandidates, 3, 20, 12)
  const keyEnv = String(opts.keyEnv || "").trim()
  return async (cards, ctx = {}) => {
    if (!url || !cards.length) return cards
    const top = cards.slice(0, maxCandidates)
    const list = top.map((c, i) => `${i + 1}. ${c.summary}`).join("\n")
    const question = String(ctx?.input?.text || ctx?.text || "").slice(0, 600)
    const headers = { "content-type": "application/json" }
    if (keyEnv && process.env[keyEnv]) headers.authorization = `Bearer ${process.env[keyEnv]}`
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 24,
        messages: [
          {
            role: "system",
            content: "你是记忆卡重排器。只输出最相关卡片的序号，逗号分隔，最多 3 个，不要解释。",
          },
          { role: "user", content: `问题：${question}\n候选卡：\n${list}` },
        ],
      }),
      signal: AbortSignal.timeout(intIn(opts.timeoutMs, 200, 10_000, 1500)),
    })
    if (!res.ok) throw new Error(`judge http ${res.status}`)
    const json = await res.json()
    const content = json?.choices?.[0]?.message?.content ?? json?.response ?? ""
    const order = [...String(content).matchAll(/\d+/g)]
      .map((m) => Number(m[0]) - 1)
      .filter((i, idx, arr) => i >= 0 && i < top.length && arr.indexOf(i) === idx)
    if (!order.length) return cards
    const chosen = order.map((i) => top[i])
    const rest = cards.filter((c) => !chosen.includes(c))
    return [...chosen, ...rest]
  }
}

export const recall = buildRecallBlock
