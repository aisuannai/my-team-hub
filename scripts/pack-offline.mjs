#!/usr/bin/env node
// 生成离线交付包：tgz + 已解压的插件目录 + 安装说明 + SHA256。
//
//   npm run pack:offline
//   -> dist-offline/opencode-team-kit-<版本>/
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const outRoot = join(root, "dist-offline")
const bundle = join(outRoot, `${pkg.name}-${pkg.version}`)
const pkgDir = join(bundle, pkg.name)

if (!existsSync(join(root, "dist", "gui-experimental.cjs"))) {
  console.error("缺少 dist/gui-experimental.cjs，请先运行 npm run build")
  process.exit(1)
}

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm"

rmSync(bundle, { recursive: true, force: true })
mkdirSync(pkgDir, { recursive: true })

// 1) npm pack：尊重 package.json 的 files/exports，不会带 node_modules
const packed = execFileSync(npmBin, ["pack", "--pack-destination", bundle, "--silent"], {
  cwd: root,
  encoding: "utf8",
})
  .trim()
  .split(/\r?\n/)
  .pop()
const tgz = join(bundle, packed)

// 2) 解压成可直接填进 plugins[].package 的目录
execFileSync("tar", ["-xzf", tgz, "-C", pkgDir, "--strip-components=1"], { stdio: "inherit" })

// 3) 校验和
const sha256 = createHash("sha256").update(readFileSync(tgz)).digest("hex")
writeFileSync(join(bundle, "SHA256SUMS.txt"), `${sha256}  ${packed}\n`, "utf8")

// 4) 安装说明
const countFiles = (dir) =>
  readdirSync(dir).reduce((n, name) => {
    const p = join(dir, name)
    return n + (statSync(p).isDirectory() ? countFiles(p) : 1)
  }, 0)

writeFileSync(
  join(bundle, "安装说明.txt"),
  `OpenCode Team Kit ${pkg.version} — 离线安装

一、把插件放到固定目录
  把本目录下的 ${pkg.name}/ 整个文件夹拷到目标机，例如：
    Linux : /opt/${pkg.name}
    Windows: D:/tools/${pkg.name}
  （也可以只拷 ${packed} 自行解压，效果相同）

二、在全局配置里指向该目录
  文件：~/.config/opencode/opencode.jsonc（Windows: C:/Users/<你>/.config/opencode/opencode.jsonc）
  在 "plugins" 数组里加：

    {
      "package": "/opt/${pkg.name}",
      // 可选：让所有窗口固定读某个 hub
      // "options": { "hub": "/home/code/opencode_main_agent" }
    }

  注意：同一插件只加载一次；如果已有指向别处的旧条目，先删掉。

三、重启 OpenCode
  插件是全局的，重启后对所有窗口生效。

四、初始化 hub
  打开任意目录（不能是已有 hub 的子目录），执行：
    /team/setup
  然后：
    /team/add-project <项目路径>
    /team/new <团队名> <项目...>
    /team/verify

说明
  - 不需要 npm install：@opencode/plugin、effect、solid-js 由 OpenCode 运行时提供。
  - 需要 OpenCode >= 2.4.3、Node.js >= 20、Git；kit 不预设模型，先 /models 登录。
  - 升级：删旧目录，解压新版到同一路径，重启 OpenCode。
  - 安装路径若有变化，改 hub 的 .opencode/team-kit.json 的 root，或设环境变量 TEAM_KIT_ROOT。

校验
  SHA256SUMS.txt 里是 ${packed} 的校验和，例如：
    sha256sum -c SHA256SUMS.txt
`,
  "utf8",
)

console.log(`离线包: ${bundle}`)
console.log(`  插件目录: ${pkgDir}（${countFiles(pkgDir)} 个文件）`)
console.log(`  压缩包  : ${packed}`)
console.log(`  sha256  : ${sha256}`)
