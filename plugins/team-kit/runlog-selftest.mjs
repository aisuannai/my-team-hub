#!/usr/bin/env node
/**
 * runlog-selftest.mjs — 运行记录读写自测。
 *
 * 用法：node plugins/team-kit/runlog-selftest.mjs
 *
 * 断言：
 *   1. 追加一行后可读回，字段完整
 *   2. 多条按写入顺序返回
 *   3. error 超过 240 字时截断并加省略号
 *   4. 文件超过阈值时轮转成 runs.jsonl.1
 *   5. 并发追加不产生半行（每行都能 JSON.parse）
 *   6. 目录不存在时自动创建
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MAX_BYTES,
  MAX_ERROR_CHARS,
  appendRunRecord,
  readRunRecords,
  runsPath,
} from "./src/runs.mjs"

const root = mkdtempSync(join(tmpdir(), "team-runlog-selftest-"))
const results = []
function check(label, ok, detail = "") {
  results.push({ label, ok, detail })
  console.log(`\n== ${label} ==`)
  console.log(`  断言: ${ok ? "PASS" : `FAIL ${detail}`}`)
}

const record = {
  mode: "project",
  target: "demo",
  agent: "worker",
  model: "provider/model",
  modelSource: "registry",
  sessionID: "ses_test_0001",
  state: "succeeded",
  elapsedMs: 1234,
  queuedMs: 0,
  timeoutMs: 0,
  exitCode: 0,
  timedOut: false,
  error: null,
  outputPath: null,
  bytes: 42,
}

// 1) 追加 + 读回
await appendRunRecord(root, record)
let rows = await readRunRecords(root)
check(
  "追加一行后可读回",
  rows.length === 1 &&
    rows[0].target === "demo" &&
    rows[0].sessionID === "ses_test_0001" &&
    typeof rows[0].ts === "string",
  JSON.stringify(rows),
)

// 2) 顺序
await appendRunRecord(root, { ...record, target: "second", state: "failed" })
rows = (await readRunRecords(root, 2)).map((r) => r.target)
check("多条按写入顺序返回", rows.join(",") === "demo,second", rows.join(","))

// 3) error 截断
await appendRunRecord(root, { ...record, state: "failed", error: "x".repeat(400) })
rows = await readRunRecords(root, 1)
check(
  `error 截断到 ${MAX_ERROR_CHARS} 字`,
  rows[0].error.length === MAX_ERROR_CHARS && rows[0].error.endsWith("…"),
  String(rows[0].error.length),
)

// 4) 轮转
const dir = join(root, "team", "dispatch-out")
rmSync(dir, { recursive: true, force: true })
await appendRunRecord(root, record)
writeFileSync(join(dir, "runs.jsonl"), "x".repeat(MAX_BYTES + 10), "utf8")
await appendRunRecord(root, { ...record, target: "after-rotate" })
const files = readdirSync(dir).sort()
const rotatedSize = readFileSync(join(dir, "runs.jsonl.1"), "utf8").length
rows = await readRunRecords(root)
check(
  "超过阈值轮转为 runs.jsonl.1",
  files.includes("runs.jsonl.1") && files.includes("runs.jsonl") && rotatedSize > MAX_BYTES,
  files.join(","),
)
check("轮转后新文件从空开始", rows.length === 1 && rows[0].target === "after-rotate", JSON.stringify(rows))

// 5) 并发追加
rmSync(dir, { recursive: true, force: true })
await Promise.all(
  Array.from({ length: 60 }, (_, i) => appendRunRecord(root, { ...record, target: `p${i}` })),
)
const raw = readFileSync(runsPath(root), "utf8").trimEnd()
const lines = raw.split(/\r?\n/)
const parsed = lines.map((line) => {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
})
check(
  "并发追加不产生半行",
  lines.length === 60 && parsed.every(Boolean),
  `lines=${lines.length} bad=${parsed.filter((ok) => !ok).length}`,
)

// 6) 目录自动创建：前几步已隐含；显式验证新 hub 根
const fresh = mkdtempSync(join(tmpdir(), "team-runlog-fresh-"))
await appendRunRecord(fresh, { ...record, target: "fresh" })
rows = await readRunRecords(fresh)
check("目录不存在时自动创建", rows.length === 1 && rows[0].target === "fresh", JSON.stringify(rows))
rmSync(fresh, { recursive: true, force: true })

rmSync(root, { recursive: true, force: true })
const passed = results.filter((r) => r.ok).length
console.log(`\n总计: ${passed}/${results.length} 场景通过`)
process.exit(passed === results.length ? 0 : 1)
