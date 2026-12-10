// 解析 team-kit 的安装位置，让 hub 里的 bin/*.mjs 不依赖固定的目录结构。
// 顺序：TEAM_KIT_ROOT > <hub>/.opencode/team-kit.json > <hub>/plugins/team-kit（旧仓库开发态兜底）
import { existsSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export function resolveKitRoot(hubDir) {
  const env = process.env.TEAM_KIT_ROOT
  if (env) return resolve(env)

  try {
    const meta = JSON.parse(readFileSync(join(hubDir, ".opencode", "team-kit.json"), "utf8"))
    if (typeof meta?.root === "string" && meta.root) {
      return isAbsolute(meta.root) ? resolve(meta.root) : resolve(hubDir, meta.root)
    }
  } catch {}

  const local = join(hubDir, "plugins", "team-kit")
  if (existsSync(join(local, "src", "model.mjs"))) return local
  return null
}

export async function loadKitModule(hubDir, rel) {
  const root = resolveKitRoot(hubDir)
  if (!root) {
    throw new Error(
      `找不到 team-kit 根目录（hub: ${hubDir}）。请设置 TEAM_KIT_ROOT，或重新运行 /team/setup。`,
    )
  }
  return import(pathToFileURL(join(root, rel)).href)
}
