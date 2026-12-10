#!/usr/bin/env node
// bootstrapHub 自测：不启动 OpenCode，只验证文件落地与安全边界。
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { bootstrapHub, findRegisteredProject, isHubDir, readHubMarker, readKitRoot } from "./src/setup.mjs"

const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), "templates", "hub")
const root = mkdtempSync(join(tmpdir(), "team-kit-setup-"))
let failed = 0

function check(name, ok, detail = "") {
  if (ok) console.log(`ok   ${name}`)
  else {
    failed++
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

try {
  const hub = join(root, "hub")
  mkdirSync(hub, { recursive: true })

  const first = bootstrapHub({ hubDir: hub, templateDir })
  check("首次初始化成功", first.ok && !first.alreadyHub, JSON.stringify(first).slice(0, 300))
  check("registry 已生成", isHubDir(hub))
  check("orchestrator 已生成", existsSync(join(hub, ".opencode", "agents", "orchestrator.md")))
  check("命令组已生成", existsSync(join(hub, ".opencode", "commands", "team", "add-project.md")))
  check("skill 已生成", existsSync(join(hub, ".opencode", "skills", "team-ops", "SKILL.md")))
  check("子项目模板已生成", existsSync(join(hub, "team", "templates", "worker.md")))
  check("CLI 脚本已生成", existsSync(join(hub, "bin", "team-dispatch.mjs")))
  check("kit marker 已生成", !!readKitRoot(hub))
  check("标记文件已加 gitignore", readFileSync(join(hub, ".opencode", ".gitignore"), "utf8").includes("team-kit.json"))
  check("opencode.json 是合法 JSON", (() => {
    try {
      const v = JSON.parse(readFileSync(join(hub, ".opencode", "opencode.json"), "utf8"))
      return v.default_agent === "orchestrator"
    } catch {
      return false
    }
  })())

  const second = bootstrapHub({ hubDir: hub, templateDir })
  check("重复初始化返回 alreadyHub", second.ok && second.alreadyHub === true)

  const child = join(hub, "child")
  mkdirSync(child, { recursive: true })
  const nested = bootstrapHub({ hubDir: child, templateDir })
  check("拒绝在 hub 子目录再建 hub", nested.ok === false && nested.nestedHub === hub)

  const sibling = join(root, "sibling")
  mkdirSync(sibling, { recursive: true })
  const okSibling = bootstrapHub({ hubDir: sibling, templateDir })
  check("允许同级目录建 hub", okSibling.ok === true)

  const marked = join(root, "marked")
  mkdirSync(join(marked, ".opencode"), { recursive: true })
  writeFileSync(
    join(marked, ".opencode", "team-hub.json"),
    JSON.stringify({ hub: join(root, "hub") }),
    "utf8",
  )
  check("读取子项目归属标记", readHubMarker(marked) === join(root, "hub"))

  const proj = join(root, "proj")
  mkdirSync(proj, { recursive: true })
  writeFileSync(
    join(hub, "team", "registry.json"),
    JSON.stringify({ teams: {}, projects: { p1: { directory: proj.replace(/\\/g, "/"), description: "x" } } }),
    "utf8",
  )
  check("按 registry 找到子项目", findRegisteredProject(hub, proj)?.name === "p1")

  const existing = join(root, "existing")
  mkdirSync(join(existing, ".opencode"), { recursive: true })
  writeFileSync(join(existing, ".opencode", "opencode.json"), '{\n  "model": "x/y"\n}\n', "utf8")
  writeFileSync(join(existing, "AGENTS.md"), "# 用户自己的说明\n", "utf8")
  const preserved = bootstrapHub({ hubDir: existing, templateDir })
  check("已有配置时保留文件", preserved.ok === true && preserved.skipped.some((p) => p.endsWith("AGENTS.md")))
  check("提示补 default_agent", (preserved.warnings ?? []).some((w) => w.includes("default_agent")))
  check("不覆盖用户 AGENTS.md", readFileSync(join(existing, "AGENTS.md"), "utf8").includes("用户自己的说明"))
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log("\n全部通过")
