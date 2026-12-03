#!/usr/bin/env node
/**
 * team-init-memory.mjs — 一条命令生成团队记忆库（零依赖，纯 Node，Windows/Linux 通用）
 *
 * 做四件事：
 *   1. 生成目录骨架 + 规矩 README + .gitignore
 *   2. 落全套脚本（从 team/templates/memory/ 复制）
 *   3. git init（main）+ 装 pre-commit 密钥扫描钩子
 *   4. 打印后续三步：改 hub options.memory、建私有远程库、冷导入历史
 *
 * 用法：
 *   node bin/team-init-memory.mjs [--dir <路径>]
 *   node bin/team-init-memory.mjs --repair        # 只补缺失文件，不覆盖已有内容
 *   node bin/team-init-memory.mjs --sync-scripts  # 强制把模板 scripts/*.mjs 覆盖到已有记忆库
 *
 * 缺省目录：hub 同级的 ../my-team-memory
 */
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SELF = fileURLToPath(import.meta.url)
const HUB_DIR = resolve(dirname(SELF), "..")
const TEMPLATE_DIR = join(HUB_DIR, "team", "templates", "memory")

const DIRS = [
  "inbox",
  "inbox/archive",
  "inbox/drafts",
  "events",
  "digest",
  "projects",
  "decisions",
  "playbooks",
  "loadouts",
  "private",
  "scripts",
  "stats",
]
const EMPTY_DIRS = ["inbox/archive", "inbox/drafts", "events", "digest", "decisions", "playbooks"]
const TOP_FILES = ["README.md", "doctrine.md", ".gitignore"]
const SCRIPT_FILES = [
  "remember.mjs",
  "query.mjs",
  "import-sessions.mjs",
  "scan-secrets.mjs",
  "setup.mjs",
  "scribe.mjs",
  "scribe-selftest.mjs",
]
const PROJECT_FILES = ["_TEMPLATE.md"]
const LOADOUT_FILES = ["_TEMPLATE.md"]

const HELP = `用法: node bin/team-init-memory.mjs [--dir <路径>] [--repair]

  --dir <路径>   记忆库生成位置（缺省：hub 同级的 ../my-team-memory）
  --repair       目标目录已存在时，只补缺失文件，绝不覆盖已有内容
  --sync-scripts 目标记忆库已存在时，强制把模板 scripts/*.mjs 覆盖过去（只动 scripts/，
                 卡片、inbox、配置等所有内容一律不碰）；脚本有 bugfix/升级时用它，
                 --repair 不会覆盖已有脚本
  -h, --help     显示本帮助

生成后到 hub 的 .opencode/opencode.json 配置 options.memory.dir / machine。`

function parseArgs(argv) {
  const out = { dir: "", repair: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--dir") {
      out.dir = String(argv[i + 1] || "").trim()
      i += 1
    } else if (a === "--repair") {
      out.repair = true
    } else if (a === "--sync-scripts") {
      out.syncScripts = true
    } else if (a === "-h" || a === "--help") {
      out.help = true
    }
  }
  return out
}

function die(msg, code = 1) {
  console.error(`team-init-memory: ${msg}`)
  process.exit(code)
}

function isDirEmpty(dir) {
  if (!existsSync(dir)) return true
  return readdirSync(dir).length === 0
}

function listMissing(target) {
  const missing = []
  for (const dir of DIRS) {
    if (!existsSync(join(target, dir))) missing.push(`${dir}/`)
  }
  for (const f of TOP_FILES) {
    if (!existsSync(join(target, f))) missing.push(f)
  }
  for (const f of SCRIPT_FILES) {
    if (!existsSync(join(target, "scripts", f))) missing.push(`scripts/${f}`)
  }
  for (const f of PROJECT_FILES) {
    if (!existsSync(join(target, "projects", f))) missing.push(`projects/${f}`)
  }
  for (const f of LOADOUT_FILES) {
    if (!existsSync(join(target, "loadouts", f))) missing.push(`loadouts/${f}`)
  }
  return missing
}

function copyInto(src, dest) {
  if (existsSync(dest)) return false
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  return true
}

function run(cmd, args, cwd) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  })
}

function ensureGitRepo(target) {
  if (existsSync(join(target, ".git"))) return { created: false }
  let r = run("git", ["init", "-b", "main"], target)
  if (r.status !== 0) {
    // 老版本 git 不支持 -b
    r = run("git", ["init"], target)
    if (r.status !== 0) return { created: false, error: String(r.stderr || r.stdout || "").trim() }
    run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], target)
  }
  return { created: true }
}

function installHook(target) {
  const setup = join(target, "scripts", "setup.mjs")
  if (!existsSync(setup)) return { ok: false, error: "scripts/setup.mjs 不存在" }
  const r = run(process.execPath, [setup], target)
  return { ok: r.status === 0, output: String(r.stdout || "").trim(), error: String(r.stderr || "").trim() }
}

function hasCommit(target) {
  const r = run("git", ["rev-parse", "--verify", "HEAD"], target)
  return r.status === 0
}

function initialCommit(target) {
  if (hasCommit(target)) return { ok: true, skipped: true }
  const add = run("git", ["add", "-A"], target)
  if (add.status !== 0) return { ok: false, error: String(add.stderr || add.stdout || "").trim() }
  const commit = run("git", ["commit", "-m", "chore: 初始化团队记忆库"], target)
  if (commit.status !== 0) {
    return { ok: false, error: String(commit.stderr || commit.stdout || "").trim() }
  }
  return { ok: true, skipped: false }
}

function printNextSteps(target) {
  const jsonPath = JSON.stringify(target)
  console.log("")
  console.log("后续三步：")
  console.log("")
  console.log("1) 在 hub 的 .opencode/opencode.json 配置记忆库：")
  console.log('   "options": { "memory": { "dir": ' + jsonPath + ', "machine": "<你的机器名>" } }')
  console.log("   dir 可写绝对路径，也可写相对 hub 的路径；换机器时改这里。")
  console.log("")
  console.log("2) 可选：建一个 GitHub 私有库并推上去（务必 private，回执含对话原文）：")
  console.log(`   cd "${target}"`)
  console.log("   git remote add origin <私有库地址>")
  console.log("   git push -u origin main")
  console.log("")
  console.log("3) 可选：冷导入本机历史会话（先看清单，确认后再全量）：")
  console.log(`   cd "${target}"`)
  console.log("   node scripts/import-sessions.mjs --dry-run")
  console.log("   node scripts/import-sessions.mjs")
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(HELP)
    return
  }
  if (!existsSync(TEMPLATE_DIR)) {
    die(`模板目录不存在：${TEMPLATE_DIR}（请在 hub 仓库内运行本脚本）`)
  }

  const target = args.dir ? resolve(args.dir) : resolve(HUB_DIR, "..", "my-team-memory")
  const existed = existsSync(target)
  const empty = isDirEmpty(target)

  // --sync-scripts：脚本算代码不算数据，强制与模板对齐；内容目录一律不碰
  if (args.syncScripts) {
    if (!existed) die(`目标目录不存在：${target}（--sync-scripts 只用于已有记忆库；新库直接 init）`)
    let updated = 0
    for (const f of SCRIPT_FILES) {
      const src = join(TEMPLATE_DIR, "scripts", f)
      const dst = join(target, "scripts", f)
      const after = readFileSync(src, "utf8")
      const before = existsSync(dst) ? readFileSync(dst, "utf8") : ""
      if (before === after) continue
      mkdirSync(dirname(dst), { recursive: true })
      writeFileSync(dst, after, "utf8")
      updated += 1
      console.log(`  覆盖 scripts/${f}`)
    }
    console.log(
      updated
        ? `✅ 已同步 ${updated} 个脚本到 ${target}（内容目录未动），改动请自行 commit`
        : `脚本已是最新，无需同步（${target}）`,
    )
    return
  }

  if (existed && !empty) {
    const missing = listMissing(target)
    if (!args.repair) {
      console.error(`team-init-memory: 目标目录已有内容，拒绝覆盖：${target}`)
      if (missing.length) {
        console.error(`缺少 ${missing.length} 项：${missing.slice(0, 12).join("、")}${missing.length > 12 ? " …" : ""}`)
        console.error("可换一个空目录（--dir <路径>），或加 --repair 只补缺失文件（不覆盖已有内容）。")
      } else {
        console.error("该目录已是完整记忆库；换路径或直接使用它。")
      }
      process.exit(1)
    }
    if (!missing.length) {
      console.log(`目标目录已是完整记忆库，无需补齐：${target}`)
    }
  }

  // 1) 骨架
  for (const dir of DIRS) mkdirSync(join(target, dir), { recursive: true })
  for (const dir of EMPTY_DIRS) {
    const keep = join(target, dir, ".gitkeep")
    if (!existsSync(keep) && readdirSync(join(target, dir)).length === 0) writeFileSync(keep, "", "utf8")
  }

  // 2) 复制模板
  let copied = 0
  for (const f of TOP_FILES) {
    if (copyInto(join(TEMPLATE_DIR, f), join(target, f))) copied += 1
  }
  for (const f of SCRIPT_FILES) {
    if (copyInto(join(TEMPLATE_DIR, "scripts", f), join(target, "scripts", f))) copied += 1
  }
  for (const f of PROJECT_FILES) {
    if (copyInto(join(TEMPLATE_DIR, "projects", f), join(target, "projects", f))) copied += 1
  }
  for (const f of LOADOUT_FILES) {
    if (copyInto(join(TEMPLATE_DIR, "loadouts", f), join(target, "loadouts", f))) copied += 1
  }

  // 3) git + 钩子
  const git = ensureGitRepo(target)
  if (git.error) {
    console.error(`team-init-memory: git init 失败：${git.error}`)
    process.exit(1)
  }
  const hook = installHook(target)
  if (!hook.ok) {
    console.error(`team-init-memory: 安装 pre-commit 钩子失败：${hook.error || "未知原因"}`)
    process.exit(1)
  }

  const commit = initialCommit(target)
  if (!commit.ok) {
    console.warn(`team-init-memory: 初始提交跳过（${commit.error || "未知原因"}）；不影响使用，记得配置 git user.name / user.email。`)
  }

  console.log(`✅ 团队记忆库已生成：${target}`)
  console.log(`   目录 ${DIRS.length} 个，复制模板 ${copied} 个文件`)
  console.log(`   git 仓库：${git.created ? "已新建（main）" : "已存在（复用）"}；pre-commit 密钥扫描：已安装`)
  console.log(`   初始提交：${commit.ok && !commit.skipped ? "已完成" : commit.skipped ? "已存在提交，跳过" : "未完成"}`)
  if (args.repair) console.log("   --repair：只补缺失文件，已有内容未改动")

  printNextSteps(target)
}

main()
