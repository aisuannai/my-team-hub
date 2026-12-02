#!/usr/bin/env node
/**
 * query.mjs — 记忆库历史检索（零依赖，纯 Node，只读）
 *
 * 扫 events/ + projects/ + digest/，按命中度排序，返回 top 5 + 文件路径 + 命中行摘录。
 * 不依赖 ripgrep：开源机器不一定装了 rg，几百张卡片 Node 全扫是毫秒级。
 *
 * 用法：
 *   node scripts/query.mjs <关键词...> [--project <名>] [--limit 5] [--json]
 *
 * 排序：task/title 命中权重最高，其次 frontmatter（project / leftovers），再次正文；
 *       多关键词命中更全的排前面。只读，无任何副作用。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SCAN_DIRS = ["events", "projects", "digest"]
const SKIP_FILES = new Set(["_TEMPLATE.md"])

function parseArgs(argv) {
  const out = { keywords: [], project: "", limit: 5, json: false, root: "" }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--project") {
      out.project = String(argv[i + 1] || "").trim()
      i += 1
    } else if (a === "--root") {
      out.root = String(argv[i + 1] || "").trim()
      i += 1
    } else if (a === "--limit") {
      const n = Number.parseInt(String(argv[i + 1] || ""), 10)
      out.limit = Number.isFinite(n) && n > 0 ? n : 5
      i += 1
    } else if (a === "--json") {
      out.json = true
    } else if (a === "-h" || a === "--help") {
      out.help = true
    } else if (!a.startsWith("--")) {
      out.keywords.push(a)
    }
  }
  return out
}

function walk(dir, out) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    let st
    try {
      st = statSync(path)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (name === "archive" || name === "drafts") continue
      walk(path, out)
    } else if (name.endsWith(".md") && !SKIP_FILES.has(name)) {
      out.push(path)
    }
  }
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  return m ? m[1] : ""
}

/** 正文：去掉 frontmatter 后的内容（避免把元数据重复计分）。 */
function documentBody(text) {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return m ? text.slice(m[0].length) : text
}

function field(fm, key) {
  const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))
  return m ? m[1].trim().replace(/^"(.*)"$/, "$1") : ""
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  const h = haystack.toLowerCase()
  const n = needle.toLowerCase()
  let count = 0
  let at = 0
  while ((at = h.indexOf(n, at)) >= 0) {
    count += 1
    at += n.length
  }
  return count
}

function excerptLines(lines, keywords, maxLines = 2) {
  const hits = []
  for (const line of lines) {
    const low = line.toLowerCase()
    if (!keywords.some((k) => low.includes(k.toLowerCase()))) continue
    const text = line.trim().replace(/\s+/g, " ")
    if (!text) continue
    hits.push(Array.from(text).slice(0, 140).join(""))
    if (hits.length >= maxLines) break
  }
  return hits
}

function scoreFile(file, keywords, projectFilter, root) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const fm = frontmatter(text)
  const project = field(fm, "project") || file.split(/[\\/]/).pop().replace(/\.md$/, "")
  if (projectFilter && project.toLowerCase() !== projectFilter.toLowerCase()) return null

  const task = field(fm, "task") || field(fm, "title") || ""
  const leftovers = field(fm, "leftovers")
  const body = documentBody(text)
  const bodyLines = body.split(/\r?\n/)

  let score = 0
  let matched = 0
  for (const k of keywords) {
    let local = 0
    local += countOccurrences(task, k) * 8
    local += countOccurrences(fm, k) * 2
    local += countOccurrences(leftovers, k) * 2
    local += countOccurrences(body, k) * 1
    if (local > 0) {
      matched += 1
      score += local
    }
  }
  if (!matched) return null
  // 命中更多关键词的优先，全部命中的额外加分
  score += matched * 2
  if (matched === keywords.length) score += 5

  const date = field(fm, "date")
  return {
    file,
    rel: relative(root, file).replace(/\\/g, "/"),
    project,
    task,
    date,
    state: field(fm, "state"),
    type: field(fm, "type"),
    leftovers,
    score,
    matched,
    excerpt: excerptLines(bodyLines, keywords),
  }
}

function printHuman(result) {
  const { keywords, project, limit, files, scanned, hits } = result
  console.log(`查询：${keywords.join(" + ")}${project ? `  （项目：${project}）` : ""}`)
  console.log(`范围：${SCAN_DIRS.join("/")}  扫描 ${scanned} 个文件  命中 ${hits} 条\n`)
  if (!files.length) {
    console.log("没有命中。换个关键词，或去掉 --project 再试。")
    return
  }
  files.slice(0, limit).forEach((h, i) => {
    const meta = [h.project, h.date, h.state, h.type].filter(Boolean).join(" · ")
    console.log(`${i + 1}. [${meta || h.rel}]  分数 ${h.score}`)
    if (h.task) console.log(`   task: ${h.task}`)
    console.log(`   ${h.rel}`)
    if (h.leftovers && h.leftovers !== "[]") console.log(`   leftovers: ${h.leftovers}`)
    for (const line of h.excerpt) console.log(`   > ${line}`)
    console.log("")
  })
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log("用法: node scripts/query.mjs <关键词...> [--project <项目名>] [--root <记忆库路径>] [--limit 5] [--json]")
    console.log("扫 events/ + projects/ + digest/，只读。")
    return
  }
  const keywords = args.keywords.filter(Boolean)
  if (!keywords.length) {
    console.error("query: 至少给一个关键词。用法：node scripts/query.mjs <关键词...> [--project <项目名>] [--root <记忆库路径>]")
    process.exit(1)
  }

  const root = args.root ? resolve(args.root) : DEFAULT_ROOT
  const files = []
  for (const dir of SCAN_DIRS) walk(join(root, dir), files)

  const scored = []
  for (const file of files) {
    const hit = scoreFile(file, keywords, args.project, root)
    if (hit) scored.push(hit)
  }
  scored.sort((a, b) => b.score - a.score || String(b.date).localeCompare(String(a.date)))
  const result = {
    keywords,
    project: args.project,
    limit: args.limit,
    scanned: files.length,
    hits: scored.length,
    files: scored.slice(0, args.limit).map((h) => ({ ...h, excerpt: h.excerpt })),
  }

  if (args.json) console.log(JSON.stringify(result, null, 2))
  else printHuman(result)
}

main()
