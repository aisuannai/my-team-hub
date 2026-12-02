#!/usr/bin/env node
/**
 * stats-selftest.mjs — B6「每卡被读统计」链路自测（不碰真库、不花模型钱）
 *
 * 验证链：真实出口 A（team-dispatch --wait）→ 召回命中 → 派单记账钩子 remember.mjs
 *        → stats/recall-hits.jsonl → 面板后端 overview() 的「被带过 N 次」。
 *
 * 做法：临时记忆库 + 假 opencode 可执行（只回显固定 JSON 与 ses_ id），不产生真实 worker 会话。
 *
 * 用法：node plugins/team-kit/stats-selftest.mjs [--keep]
 */
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { overview, search } from "./src/memory.ts"

const HUB = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const KEEP = process.argv.includes("--keep")

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log(`  PASS  ${label}`)
  else {
    failed += 1
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`)
  }
}

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
    ...opts,
  })
}

function makeMemory() {
  const root = mkdtempSync(join(tmpdir(), "stats-selftest-memory-"))
  for (const d of ["events", "projects", "decisions", "playbooks", "loadouts", "scripts", "stats", "private", "digest", "inbox"]) {
    mkdirSync(join(root, d), { recursive: true })
  }
  writeFileSync(
    join(root, "projects", "demo-backend.md"),
    [
      "---",
      "project: demo-backend",
      "status: active",
      "updated: 2026-12-03",
      "---",
      "# demo-backend · 活页",
      "",
      "## 当前目标",
      "",
      "- 维护零依赖 Node 用户 API（端口 3000）",
      "",
      "## 坑与注意",
      "",
      "- 3000 端口常被旧 node 进程占用，重启前先按端口/PID 清理（`events/e1.md`）",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    join(root, "loadouts", "demo-backend.md"),
    "- `projects/demo-backend.md` — 改后端前必看项目活页\n",
    "utf8",
  )
  writeFileSync(
    join(root, "decisions", "2026-12-01-port.md"),
    "---\ntitle: 端口处置\nproject: demo-backend\ndate: 2026-12-01\n---\n\n## 主张\n\n- 只按端口/PID 清理 node\n",
    "utf8",
  )
  // 记忆库脚本：用 hub 模板里的 remember.mjs（与新建库一致）
  cpSync(join(HUB, "team", "templates", "memory", "scripts", "remember.mjs"), join(root, "scripts", "remember.mjs"))
  return root
}

function makeStub() {
  const dir = mkdtempSync(join(tmpdir(), "stats-selftest-bin-"))
  const stub = join(dir, "opencode-stub.cmd")
  writeFileSync(
    stub,
    [
      "@echo off",
      'echo {"type":"text","part":{"text":"stats-selftest-ok"}}',
      "echo test/stub",
      "echo ses_selftest1234567890",
      "exit /b 0",
      "",
    ].join("\r\n"),
    "utf8",
  )
  return { dir, stub }
}

function readStats(memory) {
  const file = join(memory, "stats", "recall-hits.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

async function main() {
  console.log("== B6 每卡被读统计：派单 → 统计文件 → 面板 ==")
  const memory = makeMemory()
  const { dir: stubDir, stub } = makeStub()
  const logDir = mkdtempSync(join(tmpdir(), "stats-selftest-log-"))
  const task = join(logDir, "task.md")
  writeFileSync(task, "查一下 3000 端口被哪个 node 进程占了，重启 demo-backend 服务并确认 /health 正常\n", "utf8")

  // 真实出口 A 的派单流程，但 worker 是假的：只验证召回 → 钩子 → 统计
  const r = sh(process.execPath, [join(HUB, "bin", "team-dispatch.mjs"), "demo-backend", task, "--wait", "--model", "test/stub"], {
    cwd: HUB,
    env: {
      ...process.env,
      TEAM_MEMORY_DIR: memory,
      OPENCODE_BIN: stub,
      TEAM_DISPATCH_LOG_DIR: logDir,
    },
  })
  console.log(`  派单退出码：${r.status}`)
  if (r.status !== 0) console.log((r.stderr || r.stdout || "").split("\n").slice(0, 8).join("\n"))
  check("真实出口 A 派单完成（stub worker）", r.status === 0, String(r.stderr || r.stdout || "").slice(0, 300))

  // 钩子是 fire-and-forget；最多等 5 秒
  let rows = []
  for (let i = 0; i < 100; i += 1) {
    rows = readStats(memory)
    if (rows.some((x) => x.path === "projects/demo-backend.md")) break
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  const hit = rows.filter((x) => x.path === "projects/demo-backend.md")
  console.log(`  统计文件：${rows.length} 行；demo-backend 活页命中 ${hit.length} 次`)
  check("统计文件有召回记录", rows.length > 0, JSON.stringify(rows.slice(0, 2)))
  check("记录含命中的卡路径", hit.length > 0)
  check("记录含 ISO 时间", /^\d{4}-\d{2}-\d{2}T/.test(String(hit[0]?.ts || "")), String(hit[0]?.ts || ""))
  check("记录含派单来源", String(hit[0]?.source || "").startsWith("dispatch:"), String(hit[0]?.source || ""))

  // 面板后端：overview 的项目卡带 hits
  const ov = await overview(memory)
  const project = (ov.projects ?? []).find((p) => p.name === "demo-backend")
  console.log(`  面板项目卡：${project?.name} 被带过 ${project?.hits ?? "?"} 次（累计 ${ov.recallStats?.hits ?? 0}）`)
  check("面板 overview 读到被带过次数", (project?.hits ?? 0) >= hit.length, JSON.stringify(project))
  check("面板汇总有统计数", (ov.recallStats?.hits ?? 0) > 0, JSON.stringify(ov.recallStats))

  const s = await search(memory, "端口", 5)
  const searchHit = (s.hits ?? []).find((h) => h.path === "projects/demo-backend.md")
  check("搜索结果也带被带过次数", (searchHit?.hits ?? 0) > 0, JSON.stringify(searchHit))

  // 出口 B 的 payload 形状：agent 直接把 recall.cards 传给 remember.mjs --task
  const beforeB = readStats(memory).length
  const taskJson = JSON.stringify({
    project: "demo-backend",
    kind: "project",
    agent: "worker",
    title: "exit-b-stats",
    sessionID: "ses_exitb_stats_1",
    state: "succeeded",
    hub: HUB,
    text: "exit B stats ok",
    source: "dispatch:ses_exitb_stats_1",
    recall: { cards: ["decisions/2026-12-01-port.md"] },
  })
  const rb = sh(process.execPath, [join(memory, "scripts", "remember.mjs"), "--task", taskJson, "--hub", HUB], {
    cwd: memory,
    env: { ...process.env, TEAM_MEMORY_HUB: HUB },
  })
  const afterB = readStats(memory)
  check("出口 B 的 recall.cards 也能落统计", afterB.length > beforeB && afterB.some((x) => x.path === "decisions/2026-12-01-port.md"), `${beforeB} → ${afterB.length}`)
  check("出口 B 钩子不报错退出", rb.status === 0, String(rb.stderr || "").slice(0, 200))

  if (!KEEP) {
    rmSync(memory, { recursive: true, force: true })
    rmSync(stubDir, { recursive: true, force: true })
    rmSync(logDir, { recursive: true, force: true })
  } else {
    console.log(`  保留现场：${memory}`)
  }

  console.log(failed ? `\n结果：FAIL（${failed} 项）` : "\n结果：全部 PASS")
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error(e?.stack || e)
  process.exit(1)
})
