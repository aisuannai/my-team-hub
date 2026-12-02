#!/usr/bin/env node
/**
 * scribe.mjs — 日终史官的整理纪律工具（零依赖，纯 Node，ESM）
 *
 * 三条硬纪律（腾讯 v2.0.4 借来的，治「积压整理」的病）：
 *   1) 积压分批 + 断点续跑：next 取下一批，ack 才推进；进度落 private/scribe-progress.json
 *   2) 单个场景文件 ≤256KB，且只许变小不许变大：guard 截断超标文件；write 拒绝让已达上限的文件变大
 *   3) 按对话发生时间排序：批次按卡片 date 升序；merge 按事件日期升序应用，晚到的旧事实不覆盖较新结论
 *
 * 设计边界：
 *   - 只做机械整理，不做总结、不调用模型；
 *   - 只碰 projects/、digest/ 这类场景文件；events/inbox 正文一律不读改（next 只读 frontmatter + 任务名）；
 *   - 默认记忆库根 = 本脚本上一级；测试可用 --root 指向临时目录。
 *
 * 用法：
 *   node scripts/scribe.mjs next [--size 20] [--today | --since YYYY-MM-DD] [--json]
 *   node scripts/scribe.mjs ack [<batchId>]
 *   node scripts/scribe.mjs status [--json]
 *   node scripts/scribe.mjs guard <文件> [--max-bytes 262144] [--json]
 *   node scripts/scribe.mjs write <文件> [--max-bytes 262144] [--json]   # 新内容从 stdin 读
 *   node scripts/scribe.mjs merge <文件> --updates <updates.json|-> [--section 最近进展] [--dry-run] [--json]
 */
import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const MEM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const STATE_REL = join("private", "scribe-progress.json")
const DEFAULT_MAX_BYTES = 256 * 1024
const DEFAULT_BATCH = 20

function die(msg, code = 1) {
  console.error(`scribe: ${msg}`)
  process.exit(code)
}

function parseArgs(argv) {
  const out = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith("--")) {
      out._.push(a)
      continue
    }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      out.flags[key] = true
      continue
    }
    out.flags[key] = next
    i += 1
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

function byteLen(text) {
  return Buffer.byteLength(text, "utf8")
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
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

function rootOf(args) {
  const root = args.flags.root ? resolve(String(args.flags.root)) : MEM_DIR
  if (!existsSync(root)) die(`记忆库根目录不存在：${root}`)
  return root
}

function maxBytesOf(args) {
  const n = Number(args.flags["max-bytes"] || DEFAULT_MAX_BYTES)
  if (!Number.isFinite(n) || n < 1024) die(`--max-bytes 需要 ≥1024 的数字`)
  return Math.trunc(n)
}

/** 记忆库内相对路径 → 绝对路径；越界返回 null。 */
function inside(root, rel) {
  const full = resolve(root, String(rel || ""))
  const base = resolve(root)
  if (full !== base && !full.startsWith(base + sep)) return null
  return full
}

function relOf(root, full) {
  return full.slice(resolve(root).length).replace(/^[\\/]+/, "").replace(/\\/g, "/")
}

// —— 卡片读取（只读 frontmatter + task） ——

function splitFrontmatter(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return { fm: "", head: "", body: String(text || "") }
  return { fm: m[1], head: m[0], body: text.slice(m[0].length) }
}

function fmField(fm, key) {
  const m = String(fm || "").match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  if (!m) return ""
  return m[1]
    .trim()
    .replace(/^["'](.*)["']$/, "$1")
    .replace(/\s+#.*$/, "")
}

function normalizeDate(raw) {
  const m = String(raw || "").match(/(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}):?(\d{2}))?/)
  if (!m) return ""
  const time = m[2] && m[3] ? `${m[2]}:${m[3]}` : "00:00"
  return `${m[1]}T${time}`
}

/** 所有事件卡，按 frontmatter 的对话发生时间升序（晚到的旧卡也会排到前面，而不是按文件 mtime）。 */
function eventCards(root) {
  const dir = join(root, "events")
  const out = []
  let names = []
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".md") && !n.startsWith("."))
  } catch {
    return out
  }
  for (const name of names) {
    const full = join(dir, name)
    const text = readText(full)
    const { fm } = splitFrontmatter(text)
    const dateRaw = fmField(fm, "date") || name.match(/^\d{4}-\d{2}-\d{2}(?:T\d{4})?/)?.[0] || ""
    const date = normalizeDate(dateRaw) || "0000-00-00T00:00"
    out.push({
      id: fmField(fm, "id") || basename(name, ".md"),
      path: `events/${name}`,
      date,
      dateRaw,
      project: fmField(fm, "project") || "",
      task: fmField(fm, "task") || fmField(fm, "title") || "",
      name,
    })
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  return out
}

// —— 进度（断点续跑） ——

function statePath(root) {
  return join(root, STATE_REL)
}

function loadState(root) {
  let raw = ""
  try {
    raw = readFileSync(statePath(root), "utf8")
  } catch {}
  if (!raw) return { version: 1, processed: [], pending: null, updatedAt: "" }
  try {
    const st = JSON.parse(raw)
    return {
      version: 1,
      processed: Array.isArray(st.processed) ? st.processed.filter((x) => typeof x === "string") : [],
      pending: st.pending && typeof st.pending === "object" ? st.pending : null,
      updatedAt: String(st.updatedAt || ""),
    }
  } catch {
    // 进度文件损坏不阻塞整理：从空进度开始，但下次 ack 会重建
    return { version: 1, processed: [], pending: null, updatedAt: "" }
  }
}

function saveState(root, state) {
  const ids = new Set(eventCards(root).map((c) => c.id))
  // 只保留仍存在的事件 id，防止进度文件无限膨胀
  state.processed = Array.from(new Set(state.processed)).filter((id) => ids.has(id))
  state.pending = state.pending && Array.isArray(state.pending.ids)
    ? { ...state.pending, ids: state.pending.ids.filter((id) => ids.has(id)) }
    : null
  state.updatedAt = new Date().toISOString()
  writeAtomic(statePath(root), JSON.stringify(state, null, 2) + "\n")
}

function newBatchId() {
  return `b-${Date.now()}-${randomBytes(3).toString("hex")}`
}

function localToday() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function cmdNext(root, args) {
  const size = Math.max(1, Math.min(1000, Number(args.flags.size || args.flags.batch || DEFAULT_BATCH) || DEFAULT_BATCH))
  const since = args.flags.today ? localToday() : String(args.flags.since || "")
  const until = String(args.flags.until || "")
  const cards = eventCards(root).filter((c) => {
    const day = c.date.slice(0, 10)
    if (since && day < since) return false
    if (until && day > until) return false
    return true
  })
  const byId = new Map(cards.map((c) => [c.id, c]))
  const state = loadState(root)
  const processed = new Set(state.processed)
  const hadPending = Boolean(state.pending)

  let pending = state.pending
  if (pending) {
    // 中断后续跑：同一批原样返回，除非它已经全部处理完
    pending = { ...pending, ids: pending.ids.filter((id) => byId.has(id) && !processed.has(id)) }
    if (!pending.ids.length) pending = null
  }
  if (!pending) {
    const ids = cards.filter((c) => !processed.has(c.id)).slice(0, size).map((c) => c.id)
    if (ids.length) pending = { batchId: newBatchId(), ids, createdAt: new Date().toISOString() }
  }
  state.pending = pending
  saveState(root, state)

  const batch = pending
    ? pending.ids.map((id) => byId.get(id)).filter(Boolean)
    : []
  const remaining = cards.filter((c) => !processed.has(c.id) && !pending?.ids.includes(c.id)).length
  return {
    ok: true,
    batchId: pending?.batchId || "",
    resumed: hadPending && Boolean(pending),
    filter: { since, until },
    size: batch.length,
    cards: batch,
    processed: state.processed.length,
    remaining,
    total: cards.length,
  }
}

function cmdAck(root, args) {
  const state = loadState(root)
  const batchId = args._[0] || state.pending?.batchId
  if (!batchId) die("没有可确认的批次；先跑 next", 2)
  if (!state.pending || state.pending.batchId !== batchId) die(`批次不存在或已确认：${batchId}`, 2)
  const before = new Set(state.processed).size
  for (const id of state.pending.ids) state.processed.push(id)
  state.processed = Array.from(new Set(state.processed))
  state.pending = null
  saveState(root, state)
  return { ok: true, batchId, acked: state.processed.length - before, processed: state.processed.length }
}

function cmdStatus(root) {
  const cards = eventCards(root)
  const state = loadState(root)
  const processed = new Set(state.processed)
  const pending = state.pending
  return {
    ok: true,
    total: cards.length,
    processed: cards.filter((c) => processed.has(c.id)).length,
    remaining: cards.filter((c) => !processed.has(c.id)).length,
    pending: pending ? { batchId: pending.batchId, size: pending.ids.length } : null,
    oldest: cards[0]?.date || "",
    newest: cards[cards.length - 1]?.date || "",
    stateFile: STATE_REL,
  }
}

// —— 256KB 上限：只截不加 ——

const SECTION_PRIORITY = ["最近进展", "坑与注意", "遗留", "相关拍板", "当前目标"]

function sectionBlocks(body) {
  const lines = body.split(/\r?\n/)
  const blocks = []
  let current = { heading: "", lines: [] }
  for (const line of lines) {
    if (/^##\s+/.test(line.trim())) {
      blocks.push(current)
      current = { heading: line.trim().replace(/^##\s+/, ""), lines: [line] }
    } else {
      current.lines.push(line)
    }
  }
  blocks.push(current)
  return blocks
}

function sectionPriority(heading) {
  const i = SECTION_PRIORITY.indexOf(heading)
  return i < 0 ? SECTION_PRIORITY.length : i
}

function bulletDate(line) {
  const m = String(line || "").match(/^[-*]\s+(\d{4}-\d{2}-\d{2})/)
  return m ? m[1] : ""
}

/**
 * 截断场景文件：优先删最旧的条目，保留较新结论、frontmatter 和章节结构。
 * 只删 bullet；每个章节至少保留最后一条 bullet（如果只有一条）。
 */
function truncateScene(text, maxBytes) {
  if (byteLen(text) <= maxBytes) return { text, truncated: false, removed: 0 }
  const { head, body } = splitFrontmatter(text)
  const marker = "> 已按 256KB 上限截断：只保留较新条目，旧条目见 git 历史。\n\n"
  let blocks = sectionBlocks(body)

  // 收集可删除的 bullet：按章节优先级 + 同章节内旧→新
  const candidates = []
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const block = blocks[bi]
    const bullets = []
    for (let li = 0; li < block.lines.length; li += 1) {
      if (/^[-*]\s+/.test(block.lines[li].trim())) bullets.push(li)
    }
    if (bullets.length <= 1) continue
    const ordered = block.heading === "最近进展"
      ? [...bullets].sort((a, b) => (bulletDate(block.lines[a]) || "0000").localeCompare(bulletDate(block.lines[b]) || "0000") || a - b)
      : bullets
    for (const li of ordered) {
      // 至少留最后一条 bullet（最近进展留日期最新那条）
      const keep = block.heading === "最近进展"
        ? bullets.reduce((best, x) => ((bulletDate(block.lines[x]) || "") >= (bulletDate(block.lines[best]) || "") ? x : best), bullets[0])
        : bullets[bullets.length - 1]
      if (li === keep) continue
      candidates.push({ bi, li, prio: sectionPriority(block.heading) })
    }
  }
  candidates.sort((a, b) => a.prio - b.prio || a.bi - b.bi || a.li - b.li)

  const build = (removeSet) => {
    const parts = []
    if (head) parts.push(head)
    parts.push(marker)
    blocks.forEach((block, bi) => {
      const kept = block.lines.filter((_, li) => !removeSet.has(`${bi}:${li}`))
      parts.push(kept.join("\n"))
    })
    return parts.join("").replace(/\n{3,}/g, "\n\n")
  }

  const removed = new Set()
  let out = build(removed)
  for (const c of candidates) {
    if (byteLen(out) <= maxBytes) break
    removed.add(`${c.bi}:${c.li}`)
    out = build(removed)
  }

  // 极端情况：bullet 都删完还超，按 UTF-8 字符边界硬截
  if (byteLen(out) > maxBytes) {
    const buf = Buffer.from(out, "utf8").subarray(0, maxBytes)
    out = buf.toString("utf8").replace(/\uFFFD+$/g, "")
  }
  return { text: out, truncated: true, removed: removed.size }
}

function resolveScene(root, arg) {
  const raw = String(arg || "").trim()
  if (!raw) die("缺少文件路径")
  const full = isAbsolute(raw) ? resolve(raw) : inside(root, raw)
  if (!full) die(`文件不在记忆库内：${raw}`, 2)
  return full
}

function cmdGuard(root, args) {
  const full = resolveScene(root, args._[0])
  if (!existsSync(full)) die(`文件不存在：${full}`, 2)
  const maxBytes = maxBytesOf(args)
  const before = statSync(full).size
  const text = readText(full)
  const r = truncateScene(text, maxBytes)
  if (r.truncated) writeAtomic(full, r.text)
  return {
    ok: true,
    file: relOf(root, full),
    maxBytes,
    before,
    after: byteLen(r.text),
    truncated: r.truncated,
    removed: r.removed,
  }
}

function cmdWrite(root, args) {
  const full = resolveScene(root, args._[0])
  const maxBytes = maxBytesOf(args)
  const input = readFileSync(0, "utf8")
  const existing = existsSync(full) ? statSync(full).size : 0
  const existingText = existsSync(full) ? readText(full) : ""
  const wasCapped = existingText.includes("已按 256KB 上限截断")
  let next = input
  const cut = truncateScene(next, maxBytes)
  next = cut.text
  const after = byteLen(next)

  // 已达上限、或曾被截断过的场景文件：只许变小不许变大（防旧内容借重写再膨胀）
  if ((existing >= maxBytes || wasCapped) && after > existing) {
    die(`拒绝写入：${relOf(root, full)} 已满额/曾被截断，只许变小不许变大（现有 ${existing}，本次 ${after}）`, 3)
  }
  writeAtomic(full, next)
  return {
    ok: true,
    file: relOf(root, full),
    maxBytes,
    before: existing,
    after,
    truncated: cut.truncated || (existing > 0 && after < existing),
  }
}

// —— 按时间排序合并（旧事实不覆盖新结论） ——

function keyOfLine(line, explicit) {
  if (explicit) return explicit
  const marker = String(line || "").match(/<!--\s*key:\s*([^\s>]+)\s*-->/)
  if (marker) return marker[1]
  return String(line || "")
    .replace(/^[-*]\s+/, "")
    .replace(/^\d{4}-\d{2}-\d{2}[：:]\s*/, "")
    .replace(/（\s*`[^`]*`\s*）\s*$/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
}

function mergeSection(text, sectionName, updates) {
  const { head, body } = splitFrontmatter(text)
  const blocks = sectionBlocks(body)
  let block = blocks.find((b) => b.heading === sectionName)
  if (!block) {
    block = { heading: sectionName, lines: [`## ${sectionName}`] }
    blocks.push(block)
  }

  const prefix = block.lines[0]
  const existing = []
  const others = []
  for (const line of block.lines.slice(1)) {
    if (/^[-*]\s+/.test(line.trim())) {
      const m = line.trim().match(/^[-*]\s+(\d{4}-\d{2}-\d{2})[：:]\s*(.*)$/)
      const date = m ? m[1] : ""
      const rest = m ? m[2] : line.trim().replace(/^[-*]\s+/, "")
      existing.push({ line, date, rest, key: keyOfLine(line) })
    } else {
      others.push(line)
    }
  }

  // 只保留每个 key 的最新一条 update；然后按日期升序应用（晚到的旧事实后应用也不会盖掉新结论）
  const byKey = new Map()
  for (const u of updates) {
    const date = normalizeDate(u.date).slice(0, 10)
    if (!date) die(`merge update 缺少可识别日期：${JSON.stringify(u)}`, 2)
    const rest = String(u.text || "").trim()
    if (!rest) die(`merge update 缺少 text：${JSON.stringify(u)}`, 2)
    const key = String(u.key || keyOfLine(rest)).trim().toLowerCase()
    if (!key) die(`merge update 无法确定 key：${JSON.stringify(u)}`, 2)
    const cur = byKey.get(key)
    if (!cur || date >= cur.date) byKey.set(key, { key, date, rest, evidence: String(u.evidence || "") })
  }
  const ordered = [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date))

  let applied = 0
  let skipped = 0
  for (const u of ordered) {
    const found = existing.find((e) => e.key === u.key)
    if (found && found.date && found.date > u.date) {
      skipped += 1
      continue
    }
    const evidence = u.evidence ? `（\`${u.evidence.replace(/^`|`$/g, "")}\`）` : ""
    const line = `- ${u.date}：${u.rest}${evidence} <!-- key:${u.key} -->`
    if (found) {
      found.line = line
      found.date = u.date
      found.rest = u.rest
      applied += 1
    } else {
      existing.push({ line, date: u.date, rest: u.rest, key: u.key })
      applied += 1
    }
  }

  existing.sort((a, b) => {
    if (a.date && b.date) return a.date.localeCompare(b.date) || a.key.localeCompare(b.key)
    if (a.date) return -1
    if (b.date) return 1
    return 0
  })

  const newBlock = [prefix, "", ...existing.map((e) => e.line), ...others].join("\n").replace(/\n{3,}/g, "\n\n")
  block.lines = newBlock.split(/\r?\n/)
  const out = [head, blocks.map((b) => b.lines.join("\n")).join("\n\n")].filter(Boolean).join("").replace(/\n{3,}/g, "\n\n")
  return { text: out, applied, skipped }
}

function cmdMerge(root, args) {
  const full = resolveScene(root, args._[0])
  if (!existsSync(full)) die(`文件不存在：${full}`, 2)
  const section = String(args.flags.section || "最近进展")
  const updArg = String(args.flags.updates || "")
  if (!updArg) die("缺少 --updates <updates.json|->", 2)
  const raw = updArg === "-" ? readFileSync(0, "utf8") : readText(resolve(updArg))
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    die(`updates JSON 解析失败：${e.message}`, 2)
  }
  const updates = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.updates) ? parsed.updates : null
  if (!updates) die("updates 必须是数组，或 { updates: [...] }", 2)

  const maxBytes = maxBytesOf(args)
  const before = statSync(full).size
  const merged = mergeSection(readText(full), section, updates)
  const capped = truncateScene(merged.text, maxBytes)
  const result = {
    ok: true,
    file: relOf(root, full),
    section,
    applied: merged.applied,
    skipped: merged.skipped,
    before,
    after: byteLen(capped.text),
    truncated: capped.truncated,
    dryRun: Boolean(args.flags["dry-run"]),
  }
  if (!args.flags["dry-run"]) writeAtomic(full, capped.text)
  return result
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2))
}

function printHuman(cmd, r) {
  if (cmd === "next") {
    if (!r.batchId) {
      console.log("（没有待整理的事件卡）")
      return
    }
    console.log(`批次 ${r.batchId}：${r.size} 张（已整理 ${r.processed}/${r.total}，剩余 ${r.remaining}${r.filter?.since ? `，日期 ≥ ${r.filter.since}` : ""}）`)
    for (const c of r.cards) console.log(`  ${c.date.slice(0, 10)}  ${c.path}  ${c.project || ""} ${c.task || ""}`.trimEnd())
    console.log(`处理完用：node scripts/scribe.mjs ack ${r.batchId}`)
  } else if (cmd === "ack") {
    console.log(`已确认批次 ${r.batchId}：+${r.acked} 张，累计 ${r.processed} 张`)
  } else if (cmd === "status") {
    console.log(`事件卡 ${r.total} 张：已整理 ${r.processed}，剩余 ${r.remaining}${r.pending ? `，待确认批次 ${r.pending.batchId}（${r.pending.size} 张）` : "，无挂起批次"}`)
    console.log(`时间范围：${r.oldest.slice(0, 10)} → ${r.newest.slice(0, 10)}；进度文件：${r.stateFile}`)
  } else if (cmd === "guard" || cmd === "write") {
    console.log(`${r.file}：${r.before} → ${r.after} 字节（上限 ${r.maxBytes}）${r.truncated ? "，已截断" : "，无变化"}`)
  } else if (cmd === "merge") {
    console.log(`${r.file} §${r.section}：应用 ${r.applied} 条，跳过旧事实 ${r.skipped} 条；${r.before} → ${r.after} 字节${r.truncated ? "，已截断" : ""}${r.dryRun ? "（dry-run 未写盘）" : ""}`)
  }
}

function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log("用法：node scripts/scribe.mjs <next|ack|status|guard|write|merge> [参数]；详见文件头注释。")
    return
  }
  if (!["next", "ack", "status", "guard", "write", "merge"].includes(cmd)) die(`未知命令：${cmd}`, 2)
  const args = parseArgs(argv.slice(1))
  const root = rootOf(args)
  const result =
    cmd === "next" ? cmdNext(root, args)
      : cmd === "ack" ? cmdAck(root, args)
        : cmd === "status" ? cmdStatus(root)
          : cmd === "guard" ? cmdGuard(root, args)
            : cmd === "write" ? cmdWrite(root, args)
              : cmdMerge(root, args)
  if (args.flags.json) printJson(result)
  else printHuman(cmd, result)
}

main()
