// 派发运行记录（零依赖）：CLI 与插件每次派发完成都往同一份 JSONL 追加一行。
//
// 设计约束：
//   - 单行 < 4KB，POSIX O_APPEND 原子；Windows 上用 appendFile 顺序追加，不加锁。
//   - 超过阈值先 unlink 旧备份再 rename（Windows 目标存在时 rename 会失败）。
//   - error 统一截到 240 字，避免把整段堆栈写进记录。
//   - 所有失败都由调用方当 best-effort 吞掉：记录写不进去不能影响派发。
import { appendFile, mkdir, readFile, rename, stat, unlink } from "node:fs/promises"
import { join } from "node:path"

const MAX_BYTES = 2 * 1024 * 1024
const MAX_ERROR_CHARS = 240

export function runsPath(hubDir) {
  return join(hubDir, "team", "dispatch-out", "runs.jsonl")
}

/** 追加一条运行记录；字段见 PLAN 附录 B。 */
export async function appendRunRecord(hubDir, rec) {
  const dir = join(hubDir, "team", "dispatch-out")
  await mkdir(dir, { recursive: true })
  const file = join(dir, "runs.jsonl")
  try {
    const s = await stat(file)
    if (s.size > MAX_BYTES) {
      await unlink(file + ".1").catch(() => {})
      await rename(file, file + ".1")
    }
  } catch {}
  const error =
    typeof rec?.error === "string" && rec.error.length > MAX_ERROR_CHARS
      ? `${rec.error.slice(0, MAX_ERROR_CHARS - 1)}…`
      : rec?.error ?? null
  const line = JSON.stringify({ ts: new Date().toISOString(), ...rec, error }) + "\n"
  await appendFile(file, line, "utf8")
}

/** 读最近 limit 条记录（按写入顺序），坏行跳过。 */
export async function readRunRecords(hubDir, limit = 50) {
  try {
    const text = await readFile(runsPath(hubDir), "utf8")
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

export { MAX_BYTES, MAX_ERROR_CHARS }
