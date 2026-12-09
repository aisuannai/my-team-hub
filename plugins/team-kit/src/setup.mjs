// 把任意目录初始化为团队 hub 的落地逻辑。
// 纯 Node，不依赖 OpenCode 运行时：插件命令、RPC、自测脚本共用这一份。
//
// 模板来自插件包内的 templates/hub/（由 scripts/sync-templates.mjs 从仓库同步）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const REGISTRY = join("team", "registry.json")
const KIT_MARKER = join(".opencode", "team-kit.json")
const HUB_MARKER = join(".opencode", "team-hub.json")

/** 目录是否是 hub（存在 team/registry.json）。 */
export function isHubDir(dir) {
  try {
    return statSync(join(dir, REGISTRY)).isFile()
  } catch {
    return false
  }
}

/** 从 dir 往上找最近的 hub；dir 自身也算。 */
export function findParentHub(dir) {
  let cur = resolve(dir)
  for (let i = 0; i < 12; i++) {
    if (isHubDir(cur)) return cur
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
  return null
}

function listFiles(dir, base = dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base))
    else out.push(p.slice(base.length + 1))
  }
  return out
}

function copyTree(srcDir, dstDir, result) {
  for (const rel of listFiles(srcDir)) {
    const src = join(srcDir, rel)
    const dst = join(dstDir, rel)
    if (existsSync(dst)) {
      result.skipped.push(dst)
      continue
    }
    mkdirSync(dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    result.created.push(dst)
  }
}

/**
 * 初始化 hub。
 * @param {{hubDir: string, templateDir: string}} input
 *   templateDir 指向插件包里的 templates/hub
 * @returns {{
 *   ok: boolean, alreadyHub?: boolean, nestedHub?: string | null,
 *   created: string[], skipped: string[], hubDir: string, kitRoot?: string, error?: string
 * }}
 */
export function bootstrapHub({ hubDir, templateDir }) {
  const target = resolve(hubDir)
  const result = { ok: false, created: [], skipped: [], warnings: [], hubDir: target }

  if (isHubDir(target)) {
    return { ...result, ok: true, alreadyHub: true }
  }

  const nested = findParentHub(dirname(target))
  if (nested) {
    return {
      ...result,
      ok: false,
      nestedHub: nested,
      error: `上级目录 ${nested} 已经是 hub。子目录再建 hub 会因配置向上合并导致隔离失效，请换一个同级或独立目录。`,
    }
  }

  if (!existsSync(templateDir)) {
    return { ...result, ok: false, error: `模板目录不存在：${templateDir}（插件包可能缺少 templates/hub）` }
  }

  const kitRoot = resolve(templateDir, "..", "..")

  try {
    // 团队列表与项目注册表
    mkdirSync(join(target, "team"), { recursive: true })
    copyFileSync(join(templateDir, "registry.json"), join(target, REGISTRY))
    result.created.push(join(target, REGISTRY))

    // hub 自身的 OpenCode 配置（不覆盖已有配置）
    for (const [src, dst] of [
      ["opencode.json", join(".opencode", "opencode.json")],
      ["agents", join(".opencode", "agents")],
      ["commands", join(".opencode", "commands")],
      ["skills", join(".opencode", "skills")],
      ["team/templates", join("team", "templates")],
      ["bin", "bin"],
    ]) {
      const from = join(templateDir, src)
      const to = join(target, dst)
      if (!existsSync(from)) {
        result.skipped.push(`(missing template) ${src}`)
        continue
      }
      if (statSync(from).isDirectory()) {
        copyTree(from, to, result)
      } else if (existsSync(to)) {
        result.skipped.push(to)
      } else {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
        result.created.push(to)
      }
    }

    // hub 根说明：只在不存在时写，避免覆盖用户已有 AGENTS.md
    const agentsMd = join(templateDir, "AGENTS.md")
    const targetAgents = join(target, "AGENTS.md")
    if (existsSync(agentsMd) && !existsSync(targetAgents)) {
      copyFileSync(agentsMd, targetAgents)
      result.created.push(targetAgents)
    } else if (existsSync(targetAgents)) {
      result.skipped.push(targetAgents)
      result.warnings.push("已保留现有的 AGENTS.md；hub 总管规则没有写入，请自行确认其中包含团队路由说明。")
    }

    // 已有 .opencode/opencode.json 时不动它，但提醒补 default_agent
    const cfgPath = join(target, ".opencode", "opencode.json")
    if (existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8"))
        if (cfg?.default_agent !== "orchestrator") {
          result.warnings.push(
            "已保留现有的 .opencode/opencode.json；请把 default_agent 设为 orchestrator（或重命名该文件后重跑 /team/setup）。",
          )
        }
      } catch {
        result.warnings.push("已保留现有的 .opencode/opencode.json，但它不是合法 JSON；请检查 default_agent。")
      }
    }

    // 让 bin/*.mjs 在任意安装位置都能找到 model.mjs / runs.mjs
    const marker = join(target, KIT_MARKER)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, JSON.stringify({ root: kitRoot }, null, 2) + "\n", "utf8")
    result.created.push(marker)

    // 本机路径标记不进 git
    try {
      const gi = join(target, ".opencode", ".gitignore")
      let text = ""
      try {
        text = readFileSync(gi, "utf8")
      } catch {}
      if (!text.includes("team-kit.json")) {
        writeFileSync(gi, text + (text && !text.endsWith("\n") ? "\n" : "") + "team-kit.json\n", "utf8")
      }
    } catch {}

    return { ...result, ok: true, kitRoot }
  } catch (e) {
    return { ...result, ok: false, error: String(e?.stack || e) }
  }
}

/** 读 hub 的 kit 根（供 bin 脚本与诊断用）。 */
export function readKitRoot(hubDir) {
  try {
    const meta = JSON.parse(readFileSync(join(hubDir, KIT_MARKER), "utf8"))
    if (typeof meta?.root === "string" && meta.root) return meta.root
  } catch {}
  return null
}

/** 读子项目登记的所属 hub（/team/add-project 写入 .opencode/team-hub.json）。 */
export function readHubMarker(dir) {
  try {
    const meta = JSON.parse(readFileSync(join(dir, HUB_MARKER), "utf8"))
    if (typeof meta?.hub === "string" && meta.hub) return meta.hub
  } catch {}
  return null
}

/** 在 hub 的 registry 里查 dir 是否登记为子项目。 */
export function findRegisteredProject(hubDir, dir) {
  const key = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p))
  try {
    const reg = JSON.parse(readFileSync(join(hubDir, REGISTRY), "utf8"))
    const target = key(dir)
    for (const [name, p] of Object.entries(reg.projects ?? {})) {
      if (!p?.directory) continue
      const abs =
        /^[A-Za-z]:[\\/]/.test(p.directory) || p.directory.startsWith("/")
          ? p.directory
          : resolve(hubDir, p.directory)
      if (key(abs) === target) return { hub: hubDir, name }
    }
  } catch {}
  return null
}
