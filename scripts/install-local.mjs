#!/usr/bin/env node
// 把本仓库（插件包）同步到本机安装目录，供 OpenCode 以插件形式加载。
// 安装目录默认是仓库的同级目录 opencode-team-kit，可用 TEAM_KIT_INSTALL_DIR 覆盖。
//
//   npm run install:local
//   TEAM_KIT_INSTALL_DIR=/opt/opencode-team-kit npm run install:local
import { cpSync, existsSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const target = resolve(process.env.TEAM_KIT_INSTALL_DIR || join(root, "..", "opencode-team-kit"))

if (target === root) {
  console.error("安装目录不能是仓库本身")
  process.exit(1)
}
if (!existsSync(join(root, "dist", "gui-experimental.cjs"))) {
  console.error("缺少 dist/gui-experimental.cjs，请先运行 npm run build")
  process.exit(1)
}

rmSync(target, { recursive: true, force: true })
for (const entry of ["src", "dist", "templates", "package.json", "README.md"]) {
  cpSync(join(root, entry), join(target, entry), { recursive: true })
}

console.log(`已同步到 ${target}`)
console.log("重启 OpenCode 后生效；全局配置的 plugins[].package 应指向该目录。")
