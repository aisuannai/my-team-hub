#!/usr/bin/env node
/**
 * scan-secrets.mjs — 提交前密钥扫描（零依赖，纯 Node）
 *
 * 扫描对象：git 暂存区（git diff --cached）的新增行。
 * 命中 → 打印 文件:行号 + 模式 + 截断片段，exit 1 拒绝提交。
 * 白名单：private/secret-allowlist.txt（一行一个正则，命中白名单的行放行）。
 *
 * v1 从严：宁可误拦，也不让密钥进库。
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const ALLOWLIST = join(REPO, "private", "secret-allowlist.txt")

const PATTERNS = [
  { name: "OpenAI 风格 key", re: /sk-[A-Za-z0-9]{20,}/g },
  { name: "GitHub token", re: /\b(?:ghp_|github_pat_|gho_)[A-Za-z0-9_]{10,}/g },
  { name: "AWS Access Key", re: /AKIA[0-9A-Z]{16}/g },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "私钥文件头", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { name: "password 赋值", re: /\bpassword\s*[:=]\s*\S+/gi },
  { name: "token 赋值", re: /\btoken\s*[:=]\s*\S+/gi },
  { name: "secret 赋值", re: /\bsecret\s*[:=]\s*\S+/gi },
  { name: "腾讯云 AKID", re: /AKID[A-Za-z0-9]{32,}/g },
]

function loadAllowlist() {
  if (!existsSync(ALLOWLIST)) return []
  return readFileSync(ALLOWLIST, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"))
    .map((s) => {
      try {
        return new RegExp(s)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function isAllowed(line, allowlist) {
  return allowlist.some((re) => {
    re.lastIndex = 0
    return re.test(line)
  })
}

/** 只截取命中点附近的一小段，避免把密钥完整打出来。 */
function snippet(line, index) {
  const start = Math.max(0, index - 4)
  return line.slice(start, start + 16) + (line.length > start + 16 ? "…" : "")
}

function stagedDiff() {
  try {
    return execFileSync("git", ["diff", "--cached", "--unified=0", "--no-color"], {
      cwd: REPO,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (e) {
    // 非 git 环境或无暂存内容：放行
    return ""
  }
}

function main() {
  const allowlist = loadAllowlist()
  const diff = stagedDiff()
  if (!diff) process.exit(0)

  let file = ""
  let lineNo = 0
  const hits = []

  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim()
      file = p === "/dev/null" ? "" : p.replace(/^b\//, "")
      continue
    }
    if (raw.startsWith("@@")) {
      const m = raw.match(/\+(\d+)(?:,\d+)?/)
      lineNo = m ? Number(m[1]) : 0
      continue
    }
    if (!file) continue
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      const text = raw.slice(1)
      if (!isAllowed(text, allowlist)) {
        for (const { name, re } of PATTERNS) {
          re.lastIndex = 0
          let m
          while ((m = re.exec(text))) {
            hits.push({ file, line: lineNo, name, snip: snippet(text, m.index) })
            if (re.lastIndex === m.index) re.lastIndex += 1
          }
        }
      }
      lineNo += 1
    } else if (raw.startsWith(" ")) {
      lineNo += 1
    }
  }

  if (hits.length) {
    console.error("scan-secrets: 发现疑似密钥，已拒绝提交。")
    for (const h of hits.slice(0, 50)) {
      console.error(`  ${h.file}:${h.line}  [${h.name}]  ${h.snip}`)
    }
    if (hits.length > 50) console.error(`  …另有 ${hits.length - 50} 处`)
    console.error("确认是误报，把它加进 private/secret-allowlist.txt（一行一个正则）后重试。")
    process.exit(1)
  }
  process.exit(0)
}

main()
