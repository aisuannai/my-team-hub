#!/usr/bin/env node
/**
 * model-selftest.mjs — 共享模型解析（CLI 与插件同一函数）的优先级 fixture。
 *
 * 用法：node plugins/team-kit/model-selftest.mjs
 *
 * 断言矩阵：
 *   1. 项目配置 A + registry B   → B / registry（hub 选定优先）
 *   2. 项目无配置 + registry B   → B / registry
 *   3. 项目配置 A + override C   → C / 任务参数
 *   4. hub 配置 A + team B       → B / registry（hub 选定优先）
 *   5. 团队 hub 无配置 + team B  → B / registry
 *   6. 全部为空                  → "" / 无
 *   7. jsonc（注释 + 尾逗号）     → 正常解析
 *   8. 配置损坏且无 registry      → 配置解析失败（带文件路径）
 *   9. 项目配置 A + registry 空   → A / 项目配置（回落项目默认）
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resolveModel } from "./src/model.mjs"

const root = mkdtempSync(join(tmpdir(), "team-model-selftest-"))

function projectDir(name, config) {
  const dir = join(root, name)
  mkdirSync(join(dir, ".opencode"), { recursive: true })
  if (config !== undefined) writeFileSync(join(dir, ".opencode", "opencode.json"), config, "utf8")
  return dir
}

const emptyProject = projectDir("empty", undefined)
const configuredProject = projectDir(
  "configured",
  JSON.stringify({ model: "provider-a/model-a" }),
)
const hubDir = configuredProject
const teamProject = projectDir("team-project", undefined)

const cases = [
  {
    label: "项目配置 A + registry B（hub 选定优先）",
    run: () =>
      resolveModel({
        mode: "project",
        projectDir: configuredProject,
        hubDir: emptyProject,
        registryModel: "provider-b/model-b",
      }),
    expect: { model: "provider-b/model-b", source: "registry" },
  },
  {
    label: "项目无配置 + registry B",
    run: () =>
      resolveModel({
        mode: "project",
        projectDir: emptyProject,
        hubDir: emptyProject,
        registryModel: "provider-b/model-b",
      }),
    expect: { model: "provider-b/model-b", source: "registry" },
  },
  {
    label: "项目配置 A + 任务 override C",
    run: () =>
      resolveModel({
        mode: "project",
        projectDir: configuredProject,
        hubDir: emptyProject,
        registryModel: "provider-b/model-b",
        override: "provider-c/model-c",
      }),
    expect: { model: "provider-c/model-c", source: "任务参数" },
  },
  {
    label: "团队 hub 配置 A + team.model B（hub 选定优先）",
    run: () =>
      resolveModel({
        mode: "team",
        projectDir: teamProject,
        hubDir,
        registryModel: "provider-b/model-b",
      }),
    expect: { model: "provider-b/model-b", source: "registry" },
  },
  {
    label: "团队 hub 无配置 + team.model B",
    run: () =>
      resolveModel({
        mode: "team",
        projectDir: teamProject,
        hubDir: emptyProject,
        registryModel: "provider-b/model-b",
      }),
    expect: { model: "provider-b/model-b", source: "registry" },
  },
  {
    label: "全部为空",
    run: () =>
      resolveModel({ mode: "project", projectDir: emptyProject, hubDir: emptyProject }),
    expect: { model: "", source: "无" },
  },
  {
    label: "jsonc 注释与尾逗号",
    run: () => {
      const dir = projectDir(
        "jsonc",
        '{\n  // 注释\n  "model": "provider-j/model-j", /* 块注释 */\n}\n',
      )
      return resolveModel({ mode: "project", projectDir: dir, hubDir: emptyProject })
    },
    expect: { model: "provider-j/model-j", source: "项目配置" },
  },
  {
    label: "配置损坏",
    run: () => {
      const dir = projectDir("broken", '{ "model": ')
      return resolveModel({ mode: "project", projectDir: dir, hubDir: emptyProject })
    },
    check: (r) => r.model === "" && r.source === "配置解析失败" && /broken/.test(r.file),
  },
  {
    label: "项目配置 A + registry 空（回落项目默认）",
    run: () =>
      resolveModel({
        mode: "project",
        projectDir: configuredProject,
        hubDir: emptyProject,
        registryModel: "",
      }),
    expect: { model: "provider-a/model-a", source: "项目配置" },
  },
]

let passed = 0
for (const item of cases) {
  const actual = item.run()
  const ok = item.check
    ? item.check(actual)
    : actual.model === item.expect.model && actual.source === item.expect.source
  console.log(`\n== ${item.label} ==`)
  console.log(`  实际: ${actual.model || "（空）"} / ${actual.source}${actual.file ? ` / ${actual.file}` : ""}`)
  console.log(
    `  断言: ${ok ? "PASS" : `FAIL — 期望 ${item.expect ? `${item.expect.model || "（空）"} / ${item.expect.source}` : "自定义校验"}`}`,
  )
  if (ok) passed += 1
}

rmSync(root, { recursive: true, force: true })
console.log(`\n总计: ${passed}/${cases.length} 场景通过`)
process.exit(passed === cases.length ? 0 : 1)
