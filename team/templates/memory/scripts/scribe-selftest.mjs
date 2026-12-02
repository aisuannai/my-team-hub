#!/usr/bin/env node
/**
 * scribe-selftest.mjs — scribe.mjs 三条纪律的可复现自测（全在临时目录，不碰真库）
 *
 * 用法：node scripts/scribe-selftest.mjs [--keep]
 *
 * 场景 1：积压分批 + 断点续跑（中间不 ack = 模拟中断，再跑同一批）
 * 场景 2：单个场景文件 ≤256KB，已超标只截不加
 * 场景 3：按对话发生时间排序，晚到的旧事实不覆盖较新结论
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SELF = fileURLToPath(import.meta.url)
const SCRIPT = join(dirname(SELF), "scribe.mjs")
const KEEP = process.argv.includes("--keep")
const MAX = 256 * 1024

function run(root, args, input) {
  const r = spawnSync(process.execPath, [SCRIPT, args[0], ...args.slice(1), "--root", root], {
    encoding: "utf8",
    input: input || undefined,
    windowsHide: true,
    timeout: 60000,
  })
  return { code: r.status, out: String(r.stdout || ""), err: String(r.stderr || "") }
}

function runJson(root, args, input) {
  const r = run(root, [...args, "--json"], input)
  let json = null
  try {
    json = JSON.parse(r.out)
  } catch {}
  return { ...r, json }
}

function tmpRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `scribe-${label}-`))
  for (const d of ["events", "projects", "private", "digest"]) mkdirSync(join(dir, d), { recursive: true })
  return dir
}

function event(dir, name, id, date, project = "demo") {
  writeFileSync(
    join(dir, "events", name),
    `---\nid: ${id}\ndate: ${date}\nproject: ${project}\ntask: "任务 ${id}"\n---\n回执 ${id}\n`,
    "utf8",
  )
}

let failed = 0
function check(label, cond, detail) {
  if (cond) {
    console.log(`  PASS  ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`)
  }
}

// ————————————————————————————————————————————————
// 场景 1：分批 + 断点续跑
// ————————————————————————————————————————————————
function scenarioCheckpoint() {
  console.log("\n== 场景 1 · 积压分批 + 断点续跑 ==")
  const root = tmpRoot("checkpoint")
  // 故意让文件名顺序和对话发生时间不一致：晚到的旧卡（11-20）排在最后写入
  event(root, "2026-12-02T1000-a.md", "a", "2026-12-02 10:00")
  event(root, "2026-12-01T0800-c.md", "c", "2026-12-01 08:00")
  event(root, "2026-11-29T1200-d.md", "d", "2026-11-29 12:00")
  event(root, "2026-11-20T0900-b.md", "b", "2026-11-20 09:00")
  event(root, "2026-12-03T0900-e.md", "e", "2026-12-03 09:00")

  const first = runJson(root, ["next", "--size", "2"])
  const ids1 = (first.json?.cards || []).map((c) => c.id)
  console.log(`  第一批: ${ids1.join(", ")}（按对话发生时间升序）`)
  check("第一批按 date 取最早的 b,d", ids1.join(",") === "b,d", ids1.join(","))

  // 模拟中途崩溃：没有 ack，再取一次
  const again = runJson(root, ["next", "--size", "2"])
  check("中断后重跑返回同一批（batchId 不变）", again.json?.batchId === first.json?.batchId, `${again.json?.batchId} vs ${first.json?.batchId}`)
  check("中断后重跑卡片不变", (again.json?.cards || []).map((c) => c.id).join(",") === "b,d")

  const st1 = runJson(root, ["status"])
  check("进度落盘：pending 2 张", st1.json?.pending?.size === 2, JSON.stringify(st1.json?.pending))

  const ack1 = runJson(root, ["ack", first.json.batchId])
  check("ack 后累计 2 张", ack1.json?.processed === 2, JSON.stringify(ack1.json))

  const second = runJson(root, ["next", "--size", "2"])
  check("续跑取下一批 c,a", (second.json?.cards || []).map((c) => c.id).join(",") === "c,a", (second.json?.cards || []).map((c) => c.id).join(","))

  const state = JSON.parse(readFileSync(join(root, "private", "scribe-progress.json"), "utf8"))
  check("进度文件真实存在且可解析", Array.isArray(state.processed) && state.processed.length === 2, JSON.stringify(state.processed))

  // 日常模式：--today 只取当天卡片（另开一个干净根，避免挂起批次干扰）
  const rootToday = tmpRoot("today")
  const d = new Date()
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  event(rootToday, "today.md", "today", `${today} 12:00`)
  event(rootToday, "old.md", "old", "2020-01-01 09:00")
  const t = runJson(rootToday, ["next", "--size", "10", "--today"])
  check("--today 只取当天卡片", (t.json?.cards || []).length === 1 && t.json.cards[0].id === "today", JSON.stringify(t.json?.cards))
  if (!KEEP) rmSync(rootToday, { recursive: true, force: true })

  if (!KEEP) rmSync(root, { recursive: true, force: true })
}

// ————————————————————————————————————————————————
// 场景 2：≤256KB，只截不加
// ————————————————————————————————————————————————
function bigScene(newestText) {
  const lines = [
    "---",
    "project: big",
    "updated: 2030-01-01",
    "---",
    "# big · 活页",
    "",
    "## 最近进展",
    "",
  ]
  for (let i = 0; i < 4000; i += 1) {
    const y = 2020 + Math.floor(i / 365)
    const d = String((i % 365) + 1).padStart(3, "0")
    lines.push(`- ${y}-01-01：历史进展条目 ${i}，用于把场景文件撑过 256KB 的测试内容 ${"x".repeat(60)}（\`events/e${i}.md\`）`)
  }
  lines.push(`- 2030-01-01：${newestText}（\`events/newest.md\`）`)
  lines.push("")
  lines.push("## 坑与注意")
  lines.push("")
  lines.push("- 最新坑位也要保留（`events/newest.md`）")
  lines.push("")
  return lines.join("\n")
}

function scenarioSize() {
  console.log("\n== 场景 2 · 单个场景文件 ≤256KB，只许变小不许变大 ==")
  const root = tmpRoot("size")
  const big = join(root, "projects", "big.md")
  writeFileSync(big, bigScene("NEWEST-KEEP-ME"), "utf8")
  const before = statSync(big).size
  check("测试文件初始超过 256KB", before > MAX, `${before} bytes`)

  const g1 = runJson(root, ["guard", "projects/big.md"])
  const after1 = statSync(big).size
  const text1 = readFileSync(big, "utf8")
  console.log(`  截断: ${before} → ${after1} 字节，删 ${g1.json?.removed ?? "?"} 条旧 bullet`)
  check("截断后 ≤256KB", after1 <= MAX, `${after1}`)
  check("截断保留最新结论", text1.includes("NEWEST-KEEP-ME"))
  check("截断写明只截不加", text1.includes("只保留较新条目"))
  check("截断后确实变小", after1 < before, `${before} → ${after1}`)

  const g2 = runJson(root, ["guard", "projects/big.md"])
  check("再次 guard 幂等（不再变化）", g2.json?.truncated === false && statSync(big).size === after1, JSON.stringify(g2.json))

  // 已超标的文件：只截不加
  const over = join(root, "projects", "over.md")
  writeFileSync(over, bigScene("OVER-NEWEST"), "utf8")
  const overBefore = statSync(over).size
  run(root, ["guard", "projects/over.md"])
  const overCapped = statSync(over).size
  check("超标文件只截到上限内", overCapped <= MAX && overCapped < overBefore, `${overBefore} → ${overCapped}`)

  // 向曾被截断的文件写入 400KB：必须直接拒绝（只许变小不许变大）
  const huge = `# over\n\n## 最近进展\n\n${Array.from({ length: 5000 }, (_, i) => `- 2031-01-01：追加内容 ${i} ${"y".repeat(60)}`).join("\n")}\n`
  const w = run(root, ["write", "projects/over.md"], huge)
  const afterWrite = statSync(over).size
  check("向已截断文件追加 400KB 被拒绝（exit 3）", w.code === 3, `exit ${w.code}: ${w.err.trim()}`)
  check("拒绝后文件不变大", afterWrite === overCapped && afterWrite <= MAX, `${overCapped} → ${afterWrite}`)

  // 小文件正常写入
  const small = join(root, "projects", "small.md")
  writeFileSync(small, "---\nproject: small\n---\n# small\n\n## 最近进展\n\n- 2026-12-01：一条进展\n", "utf8")
  const sw = runJson(root, ["write", "projects/small.md"], "---\nproject: small\n---\n# small\n\n## 最近进展\n\n- 2026-12-01：一条进展\n- 2026-12-02：第二条进展\n")
  check("未满额文件可正常追加", sw.code === 0 && readFileSync(small, "utf8").includes("第二条进展"), sw.err)

  if (!KEEP) rmSync(root, { recursive: true, force: true })
}

// ————————————————————————————————————————————————
// 场景 3：按对话发生时间排序，旧事实不覆盖新结论
// ————————————————————————————————————————————————
function scenarioMerge() {
  console.log("\n== 场景 3 · 按对话发生时间排序，旧事实不覆盖新结论 ==")
  const root = tmpRoot("merge")
  const file = join(root, "projects", "merge.md")
  writeFileSync(
    file,
    [
      "---",
      "project: merge",
      "---",
      "# merge · 活页",
      "",
      "## 最近进展",
      "",
      "- 2026-12-02：部署方案定为 B <!-- key:deploy -->",
      "",
      "## 坑与注意",
      "",
      "- 保持原样",
      "",
    ].join("\n"),
    "utf8",
  )
  const updates = join(root, "updates.json")

  // 晚到的旧事实（11-20）不能覆盖 12-02 的结论
  writeFileSync(updates, JSON.stringify([{ key: "deploy", date: "2026-11-20", text: "部署方案用 A", evidence: "events/old.md" }]), "utf8")
  const m1 = runJson(root, ["merge", "projects/merge.md", "--updates", updates])
  const t1 = readFileSync(file, "utf8")
  console.log(`  旧事实: applied ${m1.json?.applied} skipped ${m1.json?.skipped}`)
  check("旧事实被跳过（skipped=1）", m1.json?.skipped === 1, JSON.stringify(m1.json))
  check("较新结论 B 仍在", t1.includes("部署方案定为 B"))
  check("旧结论 A 没被写进去", !t1.includes("部署方案用 A"))

  // 真正更新的 12-03 事实可以覆盖 12-02
  writeFileSync(updates, JSON.stringify([{ key: "deploy", date: "2026-12-03", text: "部署方案改用 C", evidence: "events/new.md" }]), "utf8")
  const m2 = runJson(root, ["merge", "projects/merge.md", "--updates", updates])
  const t2 = readFileSync(file, "utf8")
  check("更新的 12-03 事实被应用", m2.json?.applied === 1 && t2.includes("部署方案改用 C"), JSON.stringify(m2.json))
  check("旧结论 B 被替换", !t2.includes("部署方案定为 B"))

  // 乱序插入两条，输出必须按日期升序
  writeFileSync(
    updates,
    JSON.stringify([
      { key: "pit-2", date: "2026-12-05", text: "后一条" },
      { key: "pit-1", date: "2026-11-01", text: "前一条" },
    ]),
    "utf8",
  )
  runJson(root, ["merge", "projects/merge.md", "--updates", updates])
  const t3 = readFileSync(file, "utf8")
  const idx1 = t3.indexOf("前一条")
  const idx2 = t3.indexOf("后一条")
  check("输出按日期升序（前一条在后一条之前）", idx1 >= 0 && idx2 >= 0 && idx1 < idx2, `${idx1} / ${idx2}`)
  check("其他章节未被破坏", t3.includes("- 保持原样"))

  if (!KEEP) rmSync(root, { recursive: true, force: true })
}

scenarioCheckpoint()
scenarioSize()
scenarioMerge()

console.log(failed ? `\n结果：FAIL（${failed} 项）` : "\n结果：全部 PASS")
process.exit(failed ? 1 : 0)
