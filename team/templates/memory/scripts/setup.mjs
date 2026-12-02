#!/usr/bin/env node
/**
 * setup.mjs — 安装本地 git 钩子（幂等）
 *
 * 新机器 clone 后跑一次：node scripts/setup.mjs
 * 作用：在 .git/hooks/pre-commit 里写入 node scripts/scan-secrets.mjs。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const HOOKS = join(REPO, ".git", "hooks")
const HOOK = join(HOOKS, "pre-commit")
const MARKER = "# my-team-memory secret scan"

const block = `${MARKER}\nnode scripts/scan-secrets.mjs || exit 1\n`

mkdirSync(HOOKS, { recursive: true })

if (!existsSync(join(REPO, ".git"))) {
  console.error("setup: 当前目录不是 git 仓库，先 git init。")
  process.exit(1)
}

if (existsSync(HOOK)) {
  const cur = readFileSync(HOOK, "utf8")
  if (cur.includes(MARKER)) {
    console.log("pre-commit 已安装，跳过。")
    process.exit(0)
  }
  const next = cur.endsWith("\n") ? cur + block : cur + "\n" + block
  writeFileSync(HOOK, next, "utf8")
  console.log("已追加到现有 pre-commit 钩子。")
} else {
  writeFileSync(HOOK, `#!/bin/sh\n${block}`, "utf8")
  console.log("已写入 pre-commit 钩子。")
}

try {
  chmodSync(HOOK, 0o755)
} catch {}
