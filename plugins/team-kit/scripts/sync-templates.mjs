#!/usr/bin/env node
// 把仓库里的 hub 文件同步进插件包（npm 发布用）。
// 仓库根是唯一事实来源；插件包里 templates/ 只是发布产物，不要手改。
//
//   node plugins/team-kit/scripts/sync-templates.mjs
//   node plugins/team-kit/scripts/sync-templates.mjs --check
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, "..")
const repoRoot = join(pkgRoot, "..", "..")
const out = join(pkgRoot, "templates", "hub")

const copies = [
  ["AGENTS.md", "AGENTS.md"],
  [".opencode/agents/orchestrator.md", "agents/orchestrator.md"],
  [".opencode/commands/team", "commands/team"],
  [".opencode/skills/team-ops", "skills/team-ops"],
  ["team/templates", "team/templates"],
  ["team/registry.example.json", "registry.json"],
  ["bin/team-dispatch.mjs", "bin/team-dispatch.mjs"],
  ["bin/team-status.mjs", "bin/team-status.mjs"],
  ["bin/kit-root.mjs", "bin/kit-root.mjs"],
]

// 新 hub 的 .opencode/opencode.json：只保留默认 agent，权限写在 orchestrator.md 里
const opencodeJson = `{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "orchestrator"
}
`

function listFiles(dir) {
  const rows = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else rows.push(p)
    }
  }
  walk(dir)
  return rows
}

const check = process.argv.includes("--check")
const problems = []

if (!check) {
  rmSync(join(pkgRoot, "templates"), { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  for (const [from, to] of copies) {
    const src = join(repoRoot, from)
    const dst = join(out, to)
    if (!existsSync(src)) {
      problems.push(`缺少源文件：${from}`)
      continue
    }
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { recursive: true })
  }
  writeFileSync(join(out, "opencode.json"), opencodeJson, "utf8")
  console.log(`已同步模板 → ${join("plugins", "team-kit", "templates", "hub")}`)
  if (problems.length) {
    console.error("- " + problems.join("\n- "))
    process.exit(1)
  }
} else {
  const expected = new Map()
  expected.set(join(out, "opencode.json"), opencodeJson)
  for (const [from, to] of copies) {
    const src = join(repoRoot, from)
    const dst = join(out, to)
    if (!existsSync(src)) {
      problems.push(`缺少源文件：${from}`)
      continue
    }
    if (!existsSync(dst)) {
      problems.push(`模板缺失：${to}`)
      continue
    }
    if (statSync(src).isDirectory()) {
      for (const file of listFiles(src)) {
        const rel = file.slice(src.length + 1)
        const target = join(dst, rel)
        if (!existsSync(target)) problems.push(`模板缺失：${to}/${rel}`)
        else if (readFileSync(file, "utf8") !== readFileSync(target, "utf8"))
          problems.push(`模板过期：${to}/${rel}`)
      }
    } else if (readFileSync(src, "utf8") !== readFileSync(dst, "utf8")) {
      problems.push(`模板过期：${to}`)
    }
  }
  if (problems.length) {
    console.error("模板与仓库不一致：\n- " + problems.join("\n- "))
    process.exit(1)
  }
  console.log("模板与仓库一致")
}
