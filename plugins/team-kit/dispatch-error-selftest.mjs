#!/usr/bin/env node
/**
 * dispatch-error-selftest.mjs — 失败回执 error 字段摘要（A2②）
 *
 * 用法：node plugins/team-kit/dispatch-error-selftest.mjs
 *
 * 断言：
 *   1. idle.error 直出：错误摘要 + 首行
 *   2. assistant.error 多行：只取首行
 *   3. tool state=error：从工具错误取首行
 *   4. 全无错误信息：确定兜底文案，不返回空
 *   5. 超长首行：截断到上限，不撑爆回执
 */
import { describeSessionFailure, firstLine } from "./src/dispatch-error.mjs"

const cases = [
  {
    label: "idle.error（Agent not found）",
    run: () =>
      describeSessionFailure(
        [{ type: "idle", outcome: "failed", error: { type: "unknown", message: 'Agent not found: "worker"' } }],
        { type: "idle", outcome: "failed", error: { type: "unknown", message: 'Agent not found: "worker"' } },
      ),
    expect: 'worker 会话失败：Agent not found: "worker"',
  },
  {
    label: "assistant.error 多行只取首行",
    run: () =>
      describeSessionFailure(
        [
          { type: "idle", outcome: "failed" },
          { type: "assistant", error: { type: "provider", message: "401 Unauthorized\nstack line 1\nstack line 2" } },
        ],
        { type: "idle", outcome: "failed" },
      ),
    expect: "worker 会话失败：401 Unauthorized",
  },
  {
    label: "tool state=error 取首行",
    run: () =>
      describeSessionFailure(
        [
          {
            type: "assistant",
            content: [
              {
                type: "tool",
                state: { status: "error", error: { message: "permission denied\nat run (x.js:1)" } },
              },
            ],
          },
        ],
        { type: "idle", outcome: "failed" },
      ),
    expect: "worker 会话失败：permission denied",
  },
  {
    label: "无错误信息时兜底",
    run: () => describeSessionFailure([{ type: "idle", outcome: "failed" }], { type: "idle", outcome: "failed" }),
    expect: "worker 会话失败：未返回错误信息",
  },
  {
    label: "超长首行截断",
    run: () => firstLine("x".repeat(400)),
    check: (value) => value.length === 240 && value.endsWith("…"),
  },
]

let passed = 0
for (const item of cases) {
  const actual = item.run()
  const ok = item.check ? item.check(actual) : actual === item.expect
  console.log(`\n== ${item.label} ==`)
  console.log(`  实际: ${actual}`)
  console.log(`  断言: ${ok ? "PASS" : `FAIL — 期望 ${item.expect}`}`)
  if (ok) passed += 1
}

console.log(`\n总计: ${passed}/${cases.length} 场景通过`)
process.exit(passed === cases.length ? 0 : 1)
