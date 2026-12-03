// team-kit 插件 server part：
//   1) team_registry 工具 + 会话上下文注册表注入（仅在团队 hub location 激活）
//   2) TeamKit RPC（在任何已配置 hub 的 location 注册，供 GUI 面板与外部客户端读取）
//
// hub 解析优先级：options.hub（全局配置显式指定，推荐）> 本 location 的 team/registry.json 自动探测。
// 全局配置示例：
//   "plugins": [{ "package": "<kit绝对路径>/plugins/team-kit", "options": { "hub": "<kit绝对路径>" } }]
import { Plugin } from "@opencode/plugin"
import { TeamKit } from "./rpc.js"
import { approveDraft, overview as memoryOverview, readCard, search as memorySearch } from "./memory.js"
import { buildRecallBlock, buildRecallBlockAsync, makeHttpJudge } from "./recall.mjs"
import { describeSessionFailure } from "./dispatch-error.mjs"
import { isAbsolute, join, resolve } from "node:path"
import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"

const REGISTRY_REL = join("team", "registry.json")

interface RegistryProject {
  directory: string
  description: string
  workerAgent?: string
  capabilities?: string[]
  /** 项目默认模型（provider/model）。项目自己的 .opencode/opencode.json 里显式配置的 model 优先。 */
  model?: string
  notes?: string
}
interface Registry {
  teams: Record<string, { description?: string; projects: string[]; model?: string }>
  projects: Record<string, RegistryProject>
}

async function readRegistry(
  dir: string,
): Promise<{ ok: true; value: Registry } | { ok: false; error: string }> {
  try {
    const raw = await readFile(join(dir, REGISTRY_REL), "utf8")
    const value = JSON.parse(raw)
    if (!value || typeof value !== "object" || !value.projects) {
      return { ok: false, error: "registry 缺少 projects 字段或格式不合法" }
    }
    return { ok: true, value: value as Registry }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

async function isHub(dir: string): Promise<boolean> {
  try {
    await readFile(join(dir, REGISTRY_REL), "utf8")
    return true
  } catch {
    return false
  }
}

async function writeRegistry(dir: string, value: Registry): Promise<void> {
  const target = join(dir, REGISTRY_REL)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  const text = JSON.stringify(value, null, 2) + "\n"
  await writeFile(tmp, text, "utf8")
  try {
    await rename(tmp, target)
  } catch {
    // Windows 上目标已存在时 rename 偶发失败：退回直接写，至少不丢更新
    await writeFile(target, text, "utf8")
    try {
      await unlink(tmp)
    } catch {}
  }
}

const DISPATCH_MAX_CONCURRENCY = 8
const DISPATCH_DEFAULT_CONCURRENCY = 2
const DISPATCH_SPOOL_BYTES = 4096
const DISPATCH_PREVIEW_CHARS = 200

// 同一项目/团队的任务串行排队，避免同工作树互相覆盖
const dispatchQueues = new Map<string, Promise<void>>()

async function withDispatchLock<T>(key: string, fn: () => Promise<T>): Promise<{ value: T; waitedMs: number }> {
  const started = Date.now()
  const prev = (dispatchQueues.get(key) ?? Promise.resolve()).catch(() => {})
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  dispatchQueues.set(key, tail)
  await prev
  const waitedMs = Date.now() - started
  try {
    return { value: await fn(), waitedMs }
  } finally {
    release()
    if (dispatchQueues.get(key) === tail) dispatchQueues.delete(key)
  }
}

// 异步派发（wait:false）：同 key 子会话「运行期」串行链。回执不等运行期，由后台链收账：
// 等子会话完成 → 记忆钩子 → 结果作为合成消息推回派发会话。链挂在插件进程内，
// 服务重启会丢链（回执里带 sessionID，可手动续聊收取）。
const dispatchWatchers = new Map<string, Promise<void>>()

async function chainWatcher(key: string, fn: () => Promise<void>): Promise<void> {
  const prev = (dispatchWatchers.get(key) ?? Promise.resolve()).catch(() => {})
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => gate)
  dispatchWatchers.set(key, tail)
  await prev
  try {
    await fn()
  } finally {
    release()
    if (dispatchWatchers.get(key) === tail) dispatchWatchers.delete(key)
  }
}

async function spoolDispatchText(dir: string, target: string, sessionID: string, text: string): Promise<string> {
  const outDir = join(dir, "team", "dispatch-out")
  await mkdir(outDir, { recursive: true })
  const safe = String(target).replace(/[^A-Za-z0-9._-]+/g, "_") || "task"
  const path = join(outDir, `${Date.now()}-${safe}-${sessionID}.txt`)
  await writeFile(path, text, "utf8")
  return path
}

/** 机器本地的记忆库配置：TEAM_MEMORY_DIR > 插件 options.memory > hub .opencode/opencode.json 的 options.memory。 */
function readMemoryConfig(
  hubDir: string,
  options: any,
): {
  dir: string
  machine: string
  recall: {
    judge: string
    direct: boolean
    chat: boolean
    judgeUrl: string
    judgeModel: string
    judgeKeyEnv: string
    judgeTimeoutMs: number
  }
} | null {
  const normalize = (dir: string) => (isAbsolute(dir) ? dir : resolve(hubDir, dir))
  const recallOf = (src: any) => ({
    judge: src && typeof src.judge === "string" && src.judge.trim() ? src.judge.trim() : "off",
    // 直聊召回开关：默认开；配 recall.direct=false 可整体关掉（派单召回不受影响）。
    direct: !(src && src.direct === false),
    // 直聊落账开关：默认开；配 recall.chat=false 只关写、不关读。
    chat: !(src && src.chat === false),
    // 小模型重排（judge=http 时启用；默认 off，见 recall.mjs 的 makeHttpJudge）。
    judgeUrl: String(src?.judgeUrl || "").trim(),
    judgeModel: String(src?.judgeModel || "").trim(),
    judgeKeyEnv: String(src?.judgeKeyEnv || "").trim(),
    judgeTimeoutMs: Math.max(200, Math.min(10_000, Number(src?.judgeTimeoutMs) || 1500)),
  })
  const envDir = String(process.env.TEAM_MEMORY_DIR || "").trim()
  if (envDir)
    return {
      dir: normalize(envDir),
      machine: "env",
      recall: { judge: "off", direct: true, chat: true, judgeUrl: "", judgeModel: "", judgeKeyEnv: "", judgeTimeoutMs: 1500 },
    }
  const fromOptions = options?.memory
  if (fromOptions && typeof fromOptions.dir === "string" && fromOptions.dir.trim()) {
    return {
      dir: normalize(fromOptions.dir.trim()),
      machine: String(fromOptions.machine || "windows-home"),
      recall: recallOf(options?.recall),
    }
  }
  try {
    const raw = readFileSync(join(hubDir, ".opencode", "opencode.json"), "utf8")
    const parsed = JSON.parse(raw)
    const mem = parsed?.options?.memory
    if (mem && typeof mem.dir === "string" && mem.dir.trim()) {
      return {
        dir: normalize(mem.dir.trim()),
        machine: String(mem.machine || "windows-home"),
        recall: recallOf(parsed?.options?.recall),
      }
    }
  } catch {}
  return null
}

/** 按配置构造小模型重排器；未启用（judge=off / 没有 url）返回 null，召回退回关键词。 */
function judgeFnOf(cfg: { recall: { judge: string; judgeUrl: string; judgeModel: string; judgeKeyEnv: string; judgeTimeoutMs: number } }) {
  if (cfg.recall.judge !== "http" || !cfg.recall.judgeUrl) return null
  return makeHttpJudge({
    url: cfg.recall.judgeUrl,
    model: cfg.recall.judgeModel,
    keyEnv: cfg.recall.judgeKeyEnv,
    timeoutMs: cfg.recall.judgeTimeoutMs,
  })
}

function appendHookError(hubDir: string, message: string): void {
  try {
    mkdirSync(join(hubDir, ".opencode"), { recursive: true })
    appendFileSync(join(hubDir, ".opencode", "hook-error.log"), `${new Date().toISOString()} ${message}\n`, "utf8")
  } catch {}
}

/** fire-and-forget：记忆钩子，失败不影响派发。同步 spawn，保证工具返回前钩子已启动。 */
function fireMemoryHook(hubDir: string, options: any, payload: Record<string, any>): void {
  try {
    const cfg = readMemoryConfig(hubDir, options)
    if (!cfg) return
    const script = join(cfg.dir, "scripts", "remember.mjs")
    if (!existsSync(script)) {
      appendHookError(hubDir, `remember.mjs 不存在：${script}`)
      return
    }
    const task = JSON.stringify({ ...payload, machine: cfg.machine, hub: hubDir })
    // 插件跑在 OpenCode 自带运行时里，process.execPath 不一定是 node：显式用 PATH 里的 node。
    const nodeBin = process.env.TEAM_MEMORY_NODE || "node"
    const child = spawn(nodeBin, [script, "--task", task, "--hub", hubDir], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: hubDir,
    })
    child.on("error", (e) => appendHookError(hubDir, `spawn 失败：${String(e)}`))
    child.unref()
  } catch (e) {
    appendHookError(hubDir, `记忆钩子异常：${String((e as any)?.stack || e)}`)
  }
}

function parseModelRef(value?: string | null) {
  if (!value) return undefined
  const [base, variant] = String(value).split("#")
  const slash = base.indexOf("/")
  if (slash <= 0 || slash === base.length - 1) return undefined
  return {
    providerID: base.slice(0, slash),
    id: base.slice(slash + 1),
    ...(variant && variant !== "default" ? { variant } : {}),
  }
}

function finalAssistantText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.type === "assistant") {
      return (m.content ?? [])
        .filter((p: any) => p?.type === "text")
        .map((p: any) => p.text)
        .join("\n")
    }
  }
  return ""
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}

export default Plugin.define({
  id: "team-kit",
  async setup(ctx) {
    const localDir = ctx.location.directory
    const optionHub = typeof (ctx.options as any)?.hub === "string" ? (ctx.options as any).hub as string : undefined

    const localIsHub = await isHub(localDir)
    let hubDir: string | undefined = localIsHub ? localDir : undefined
    if (!hubDir && optionHub && (await isHub(optionHub))) {
      hubDir = optionHub
    }

    // 没有 hub 可用（且本 location 不是 hub）：不注册任何能力
    if (!localIsHub && !hubDir) return

    // —— 1) hub 专属能力：注册表注入 + 结构化管理工具（只在 hub location）——
    const cleanups: Array<() => Promise<void> | void> = []
    if (localIsHub) {
      // 直聊召回去重：sessionID -> 已注入过的最后一条用户消息标识。
      // 一轮对话会有多次模型请求（工具循环），只在该轮第一条请求上注入一次。
      const directRecallSeen = new Map<string, string>()
      // 本轮带过哪些卡：落账时写进召回统计（面板「被带过 N 次」）。
      const directRecallCards = new Map<string, string[]>()
      const hookReg = await ctx.session.hook("context", async (event: any) => {
        const result = await readRegistry(localDir)
        if (result.ok) {
          event.system.push({
            type: "text",
            text:
              `<team_registry>\n${JSON.stringify(result.value, null, 2)}\n</team_registry>\n` +
              "以上 team_registry 块是团队项目的单一事实来源（projects=子项目清单，teams=团队模式）。" +
              "需要变更时用 team_registry 工具，不要手改文件。",
          })
        }
        // —— 直聊兜底召回（只读，失败静默）——
        // 派单简报尾巴已自带【记忆提醒】；这里补的是「用户直接与团队头对话」这条通道。
        try {
          const agent = String(event.agent || "")
          if (!agent.startsWith("team/")) return
          const messages = Array.isArray(event.messages) ? event.messages : []
          let last: any = null
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === "user") {
              last = messages[i]
              break
            }
          }
          if (!last) return
          const text = (Array.isArray(last.content) ? last.content : [])
            .filter((p: any) => p?.type === "text" && typeof p.text === "string")
            .map((p: any) => p.text)
            .join("\n")
            .trim()
          // 空消息、派单简报（已带提醒）、synthetic 背景消息都不再召回。
          if (!text || text.includes("【记忆提醒】") || /^<(background-result|system|skill)/.test(text)) return
          const sid = String(event.sessionID)
          const key = String(last.id || text.slice(0, 80))
          if (directRecallSeen.get(sid) === key) return
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg || !cfg.recall.direct) return
          if (directRecallSeen.size > 500) directRecallSeen.clear()
          directRecallSeen.set(sid, key)
          const teamName = agent.slice("team/".length)
          const team = (result.ok ? (result.value as any)?.teams?.[teamName] : null) as any
          const projects = Array.isArray(team?.projects) ? team.projects.map(String) : []
          const judgeFn = judgeFnOf(cfg as any)
          const rec = await buildRecallBlockAsync(cfg.dir, {
            project: teamName,
            ...(projects.length ? { projects } : {}),
            bot: agent,
            text: text.slice(0, 4000),
            judge: cfg.recall.judge,
            ...(judgeFn ? { judgeFn, judgeTimeoutMs: cfg.recall.judgeTimeoutMs } : {}),
            maxCards: 3,
            maxChars: 500,
            hint: false,
          })
          if (!rec.markdown) return
          if (rec.cards.length) directRecallCards.set(sid, rec.cards.map((c: any) => String(c.path)))
          event.system.push({
            type: "text",
            text:
              rec.markdown +
              "\n（以上由记忆库按本次问题自动带出，只作参考；与当前代码或现场事实冲突时，以代码/现场为准。卡片里的结论与遗留细节可直接只读对应文件。）",
          })
        } catch (e) {
          appendHookError(hubDir!, `直聊召回异常：${String((e as any)?.stack || e)}`)
        }
      })
      cleanups.push(() => hookReg.dispose())

      // —— 直聊落账（第 2 步）——
      // 团队头会话每轮结束（且没有后台任务）时，把「问题 + 最终回答」记进团队记忆库：
      // 复用派单同一条记账通道（remember.mjs），source 带消息 ID，天然幂等；
      // 派单会话由派单钩子记账，这里跳过，避免一份活两张卡。
      const idleReg = await ctx.session.hook("experimental.idle", async (event: any) => {
        try {
          const background = Array.isArray(event?.background) ? event.background : []
          if (background.length) return // 还有后台任务（子代理/命令）在跑：等它回来那一轮再记
          const sessionID = String(event?.sessionID || "")
          if (!sessionID) return
          const info: any = await ctx.session.get({ sessionID })
          const agent = String(info?.agent || "")
          if (!agent.startsWith("team/")) return
          const sessionTitle = String(info?.title || "")
          // 派单会话（插件 team-<目标>-<毫秒> / CLI tX-…）由派单钩子记账。
          if (/^team-.+-\d{13}$/.test(sessionTitle) || sessionTitle.startsWith("tX-")) return
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg || !cfg.recall.chat) return
          const msgs: any[] = ((await ctx.session.context({ sessionID })) as any[]) || []
          let lastUser: any = null
          let firstUserText = ""
          let lastAssistantText = ""
          const userTexts: string[] = []
          for (const m of msgs) {
            if (m?.type === "user" && typeof m.text === "string") {
              if (!firstUserText) firstUserText = m.text
              lastUser = m
              userTexts.push(m.text)
            } else if (m?.type === "assistant" && Array.isArray(m.content)) {
              const text = m.content
                .filter((p: any) => p?.type === "text" && typeof p.text === "string")
                .map((p: any) => p.text)
                .join("\n")
                .trim()
              if (text) lastAssistantText = text
            }
          }
          if (!lastUser) return
          const question = String(lastUser.text || "").trim()
          if (!question || question.includes("【记忆提醒】")) return
          // 派单简报类的长任务包不按直聊记：看「长 + 任务包特征」，避免把用户粘的报错栈误判成派单。
          if (firstUserText.length > 3000 && /【任务|任务包|回执|验收标准|禁止修改/.test(firstUserText)) return
          // 只记有实质内容的轮次：答案不足 200 字的多是寒暄、短确认或反问，不入库。
          if (Array.from(lastAssistantText).length < 200) return
          const teamName = agent.slice("team/".length)
          // 标题优先用本轮问题；"开始吧/继续"这类短指令回退到最近一条有实义的问题，保证召回能命中。
          const titleSource =
            [...userTexts].reverse().find((t) => Array.from(String(t).trim()).length >= 8) || question
          const title = Array.from(String(titleSource).replace(/\s+/g, " ").trim()).slice(0, 40).join("")
          const receipt = `> 问：${Array.from(question).slice(0, 500).join("")}\n\n${lastAssistantText}`
          const recallCards = directRecallCards.get(sessionID) || []
          directRecallCards.delete(sessionID)
          fireMemoryHook(hubDir!, (ctx as any).options, {
            project: teamName,
            title,
            sessionID,
            state: "succeeded",
            kind: "team",
            agent,
            text: receipt,
            source: `chat:${sessionID}:${String(lastUser.id || title)}`,
            ...(recallCards.length ? { recall: { cards: recallCards } } : {}),
          })
        } catch (e) {
          appendHookError(hubDir!, `直聊落账异常：${String((e as any)?.stack || e)}`)
        }
      })
      cleanups.push(() => idleReg.dispose())

      const toolReg = await ctx.tool.transform((editor) => {
        editor.namespace({ name: "team", description: "多 agent 团队管理" })
        editor.add({
          name: "registry",
          description:
            "读写团队项目注册表 team/registry.json。action=list|add|update|remove|model；add/update 需要 name，add 还需要 directory 与 description；model 需要 name（项目）或 team（团队）与 model（传空串清除）。",
          options: { namespace: "team", codemode: true },
          input: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["list", "add", "update", "remove", "model"] },
              name: { type: "string", description: "项目或 team 的键名" },
              directory: { type: "string", description: "add/update 项目时：项目目录（用 / 分隔）" },
              description: { type: "string", description: "add/update 项目时：能力简介卡" },
              workerAgent: { type: "string", description: "add/update 项目时：worker agent ID" },
              model: {
                type: "string",
                description:
                  "默认模型（provider/model，如 <provider>/<model>）。action=model 时按 name 写项目、按 team 写团队；项目 .opencode 配置里显式配置的 model 优先；传空串表示清除。",
              },
              capabilities: {
                type: "array",
                items: { type: "string" },
                description: "add/update 项目时：可承接的任务类型",
              },
              notes: { type: "string", description: "add/update 项目时：约束与提醒" },
              projects: {
                type: "array",
                items: { type: "string" },
                description: "更新 teams.<name>.projects 时使用（配合 team 参数）",
              },
              team: { type: "string", description: "team 键名（配合 projects 或 action=model 使用）" },
              teamDescription: { type: "string", description: "新建/更新 team 时的一句话描述" },
            },
            required: ["action"],
            additionalProperties: false,
          },
          execute: async (rawInput: any) => {
            const a = rawInput as Record<string, any>
            const read = await readRegistry(localDir)
            if (!read.ok) return { content: `读取注册表失败：${(read as any).error}` }
            const reg = read.value
            const name = a.name as string | undefined

            if (a.action === "list") {
              return { content: JSON.stringify(reg, null, 2) }
            }
            if (!name && !a.team) {
              return { content: "错误：该 action 需要 name 参数（或提供 team 更新/删除团队）" }
            }

            // 单独设置/清除默认模型：只动 model 字段，避免 update 的必填校验与字段覆盖
            if (a.action === "model") {
              if (a.model === undefined) {
                return { content: "错误：action=model 需要 model 参数（传空串表示清除）" }
              }
              const m = String(a.model).trim()
              // 团队模型：team=<团队名>，且没有给 name
              if (!name && a.team) {
                const team = reg.teams[a.team]
                if (!team) return { content: `错误：团队 ${a.team} 不存在` }
                if (m) team.model = m
                else delete team.model
                await writeRegistry(localDir, reg)
                return {
                  content: m
                    ? `已将团队 ${a.team} 的默认模型设为 ${m}。\n注意：已生成的团队头 agent 需同步 frontmatter 的 model 行（或重新 /team/new）。`
                    : `已清除团队 ${a.team} 的默认模型。`,
                }
              }
              const proj = reg.projects[name!]
              if (!proj) return { content: `错误：项目 ${name} 不存在` }
              if (m) proj.model = m
              else delete proj.model
              await writeRegistry(localDir, reg)
              return {
                content: m
                  ? `已将项目 ${name} 的默认模型设为 ${m}。\n注意：若该项目 .opencode/opencode.json 里另有 model，以项目配置为准。`
                  : `已清除项目 ${name} 的默认模型。`,
              }
            }

            // 删除团队（不涉及项目本体）
            if (a.action === "remove" && !name && a.team) {
              if (!reg.teams[a.team]) return { content: `错误：团队 ${a.team} 不存在` }
              delete reg.teams[a.team]
              await writeRegistry(localDir, reg)
              return { content: `已移除团队 ${a.team}。当前 teams：${Object.keys(reg.teams).join(", ")}` }
            }

            if (name && (a.action === "add" || a.action === "update")) {
              if (!a.directory || !a.description) {
                return { content: "错误：add/update 项目需要 directory 与 description" }
              }
              const existing = reg.projects[name]
              if (a.action === "add" && existing) {
                return { content: `错误：项目 ${name} 已存在，请改用 update` }
              }
              reg.projects[name] = {
                ...(existing ?? {}),
                directory: a.directory,
                description: a.description,
                workerAgent: a.workerAgent ?? existing?.workerAgent ?? "worker",
                capabilities: a.capabilities ?? existing?.capabilities ?? [],
                notes: a.notes ?? existing?.notes,
              }
              if (a.model !== undefined) {
                const m = String(a.model).trim()
                if (m) reg.projects[name].model = m
                else delete reg.projects[name].model
              }
            } else if (name && a.action === "remove") {
              if (!reg.projects[name]) return { content: `错误：项目 ${name} 不存在` }
              delete reg.projects[name]
              for (const t of Object.values(reg.teams)) {
                t.projects = t.projects.filter((p) => p !== name)
              }
            } else if (!name) {
              // team-only 更新：不涉及任何项目
            } else {
              return { content: `错误：未知 action ${a.action}` }
            }

            if (a.team && a.projects) {
              if (!reg.teams[a.team]) {
                reg.teams[a.team] = { description: a.teamDescription ?? "", projects: a.projects }
              } else {
                reg.teams[a.team].projects = a.projects
                if (a.teamDescription) reg.teams[a.team].description = a.teamDescription
              }
            }

            await writeRegistry(localDir, reg)
            return { content: `已更新。当前注册表：\n${JSON.stringify(reg, null, 2)}` }
          },
        })

        editor.add({
          name: "dispatch",
          description:
            "进程内并发派发：按注册表给每个项目/团队开独立 session（location.directory）。同一项目/团队的任务自动排队（防同工作树冲突）；支持单任务 timeoutMs 超时中断、超过 4KB 的结果落盘（回执只带路径+200 字摘要）、sessionID 续聊、json/patch 交接。默认并发 2，上限 8。默认前台等全部完成（wait:true）；传 wait:false 立即回执（state=dispatched），子会话后台串行运行，完成后结果自动作为合成消息推回本会话（含 sessionID，可续聊）——长任务一律用它，别在前台死等。",
          options: { namespace: "team", codemode: true },
          input: {
            type: "object",
            properties: {
              tasks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    project: { type: "string", description: "registry.projects 的键名（与 team 二选一）" },
                    team: { type: "string", description: "registry.teams 的键名，派给团队头（与 project 二选一）" },
                    prompt: { type: "string", description: "完整、自包含的任务描述" },
                    agent: { type: "string", description: "覆盖 agent，默认取项目 workerAgent" },
                    model: { type: "string", description: "覆盖模型 provider/model#variant" },
                    sessionID: { type: "string", description: "已有会话 ID；提供时在该会话续聊，不再新建" },
                    format: { type: "string", enum: ["text", "json", "patch"], description: "交接格式；json/patch 会追加输出约束" },
                    timeoutMs: { type: "number", description: "该任务超时毫秒数；0/省略表示不限。超时会中断 session 并标记 timeout" },
                  },
                  required: ["prompt"],
                  additionalProperties: false,
                },
                description: "要并发派发的项目任务",
              },
              concurrency: { type: "number", description: "并发数，默认 2，最大 8" },
              timeoutMs: { type: "number", description: "所有任务的默认超时毫秒数；单任务 timeoutMs 优先，0/省略表示不限" },
              wait: {
                type: "boolean",
                description:
                  "true（默认）前台等全部子会话完成再返回；false 立即回执（state=dispatched），子会话后台串行运行，完成后结果作为合成消息自动推回本会话（含 sessionID，可续聊）",
              },
            },
            required: ["tasks"],
            additionalProperties: false,
          },
          execute: async (rawInput: any, toolCtx: any) => {
            const a = rawInput as Record<string, any>
            const parentSessionID = String((toolCtx as any)?.sessionID || "")
            const read = await readRegistry(localDir)
            if (!read.ok) return { content: `读取注册表失败：${(read as any).error}` }
            const reg = read.value
            const tasks: any[] = Array.isArray(a.tasks) ? a.tasks : []
            if (!tasks.length) return { content: "错误：tasks 不能为空" }
            const concurrency = Math.max(
              1,
              Math.min(DISPATCH_MAX_CONCURRENCY, Number(a.concurrency) || DISPATCH_DEFAULT_CONCURRENCY),
            )
            const globalTimeout = Math.max(0, Math.min(86_400_000, Number(a.timeoutMs) || 0))
            const startedAll = Date.now()
            // 记忆库配置每批读一次；召回在插件进程内完成，不进 hub 会话上下文。
            const memoryCfg = readMemoryConfig(hubDir!, (ctx as any).options)

            const results = await mapLimit(tasks, concurrency, async (task: any) => {
              const started = Date.now()
              const teamName = String(task.team || "")
              const projectName = String(task.project || "")
              const target = teamName || projectName
              let directory = ""
              let agent = ""
              let model: string | null = null
              // 团队派单：把 registry.teams.<团队>.projects 作为成员项目清单交给召回（v2-A3）。
              let recallProjects: string[] = []
              if (teamName) {
                const team = reg.teams?.[teamName]
                if (!team) {
                  return { target, kind: "team", state: "failed", elapsedMs: 0, error: `团队 ${teamName} 未登记` }
                }
                directory = localDir
                agent = String(task.agent || `team/${teamName}`)
                model = task.model || team.model || null
                recallProjects = Array.isArray(team.projects) ? team.projects.map(String) : []
              } else if (projectName) {
                const project = reg.projects[projectName]
                if (!project) {
                  return { target, kind: "project", state: "failed", elapsedMs: 0, error: `项目 ${projectName} 未登记` }
                }
                directory = /^[A-Za-z]:[\\/]/.test(project.directory)
                  ? project.directory
                  : resolve(localDir, project.directory)
                agent = String(task.agent || project.workerAgent || "worker")
                model = task.model || project.model || null
              } else {
                return { target: "", kind: "unknown", state: "failed", elapsedMs: 0, error: "每个 task 需要 project 或 team" }
              }
              const modelRef = parseModelRef(model || undefined)
              // 模型兜底：新建会话没解析到模型时拒绝创建——裸会话会回落全局默认模型，
              // 在被地区封锁的链路上曾整批 403（RegionError）。续聊（sessionID）不需要模型。
              if (!task.sessionID && !modelRef) {
                return {
                  target,
                  kind: teamName ? "team" : "project",
                  agent,
                  model,
                  state: "failed",
                  elapsedMs: 0,
                  error: `未解析到模型：请在注册表给 ${
                    teamName ? `teams.${teamName}` : `projects.${projectName}`
                  } 配 model（provider/model），或在任务里显式传 tasks[].model；已拒绝创建无模型会话`,
                }
              }
              let prompt = String(task.prompt || "")
              const rawPrompt = prompt
              if (task.format === "json") {
                prompt += "\n\n只输出一个合法 JSON 对象，不要 Markdown 代码围栏，不要解释。"
              } else if (task.format === "patch") {
                prompt += "\n\n只输出 unified diff（从 ---/+++ 或 diff --git 开始），不要 Markdown 代码围栏，不要修改文件。"
              }
              // 装备式召回：在派单简报末尾附记忆提醒；失败/超时静默跳过，不影响派发。
              let recallInfo: { cards: string[]; elapsedMs: number; degraded: string[] } = {
                cards: [],
                elapsedMs: 0,
                degraded: [],
              }
              if (memoryCfg) {
                try {
                  const judgeFn = judgeFnOf(memoryCfg as any)
                  const rec = await buildRecallBlockAsync(memoryCfg.dir, {
                    project: target,
                    ...(recallProjects.length ? { projects: recallProjects } : {}),
                    bot: agent,
                    text: String(task.prompt || ""),
                    doctrine: true,
                    judge: memoryCfg.recall.judge,
                    ...(judgeFn ? { judgeFn, judgeTimeoutMs: memoryCfg.recall.judgeTimeoutMs } : {}),
                    hint: true,
                  })
                  if (rec.markdown) prompt += `\n\n${rec.markdown}`
                  recallInfo = {
                    cards: rec.cards.map((c) => c.path),
                    elapsedMs: rec.elapsedMs,
                    degraded: rec.degraded,
                  }
                } catch (e) {
                  appendHookError(hubDir!, `召回异常：${String((e as any)?.stack || e)}`)
                }
              }
              const timeoutMs = Math.max(0, Math.min(86_400_000, Number(task.timeoutMs ?? globalTimeout) || 0))
              const key = `${teamName ? "team" : "project"}:${target}`
              // 建会话（或续聊已有会话）并发送任务包。
              const spawnSession = async (): Promise<string> => {
                let sessionID = String(task.sessionID || "")
                if (!sessionID) {
                  const created = await ctx.session.create({
                    title: `team-${target}-${Date.now()}`,
                    location: { directory },
                    agent,
                    ...(modelRef ? { model: modelRef } : {}),
                  })
                  sessionID = created.id
                }
                await ctx.session.prompt({ sessionID, text: prompt })
                return sessionID
              }
              // 收账：等子会话跑完，产出结构化结果（elapsedMs 从收账开始计）。
              const collectResult = async (sessionID: string): Promise<any> => {
                const collectStarted = Date.now()
                let timedOut = false
                let interrupted = false
                if (timeoutMs > 0) {
                  let timer: any
                  const timeout = new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(true), timeoutMs)
                  })
                  const done = ctx.session
                    .wait({ sessionID })
                    .then(() => false)
                    .catch(() => false)
                  timedOut = await Promise.race([done, timeout])
                  clearTimeout(timer)
                  if (timedOut) {
                    try {
                      const r = await ctx.session.interrupt({ sessionID })
                      interrupted = Boolean((r as any)?.interrupted)
                    } catch {}
                  }
                } else {
                  await ctx.session.wait({ sessionID })
                }
                let messages: any[] = []
                try {
                  messages = (await ctx.session.context({ sessionID })) as any[]
                } catch {}
                const idle = [...messages].reverse().find((m: any) => m?.type === "idle")
                let text = finalAssistantText(messages)
                if (task.format === "json") {
                  try {
                    text = JSON.stringify(JSON.parse(text))
                  } catch {
                    // 让调用方看到原始文本，不静默吞错
                  }
                }
                const textBytes = Buffer.byteLength(text, "utf8")
                let outputPath: string | undefined
                if (textBytes > DISPATCH_SPOOL_BYTES) {
                  outputPath = await spoolDispatchText(localDir, target, sessionID, text)
                  text = text.slice(0, DISPATCH_PREVIEW_CHARS)
                }
                const state = timedOut ? "timeout" : ((idle as any)?.outcome ?? "unknown")
                return {
                  target,
                  kind: teamName ? "team" : "project",
                  sessionID,
                  agent,
                  model,
                  resumed: Boolean(task.sessionID),
                  format: task.format || "text",
                  state,
                  timedOut,
                  ...(timedOut ? { interrupted } : {}),
                  ...(state === "failed" ? { error: describeSessionFailure(messages, idle) } : {}),
                  ...(timeoutMs ? { timeoutMs } : {}),
                  elapsedMs: Date.now() - collectStarted,
                  textBytes,
                  ...(outputPath ? { outputPath, truncated: true } : {}),
                  recall: recallInfo,
                  text,
                }
              }
              // 异步收账后的推送：把结果作为合成消息送回派发会话，父会话被唤醒即可转述或续聊。
              const pushReceipt = async (sessionID: string, result: any): Promise<void> => {
                if (!parentSessionID) return
                const lines = [
                  `【team-dispatch 回执】${target} ${result.state ?? "unknown"}（运行 ${Math.round(
                    (result.elapsedMs ?? 0) / 1000,
                  )}s）`,
                  `sessionID: ${sessionID}`,
                ]
                if (result.outputPath) lines.push(`全文落盘: ${result.outputPath}`)
                lines.push("", result.error ? `失败原因：${result.error}` : result.text || "（无文本输出）")
                await ctx.session.synthetic({
                  sessionID: parentSessionID,
                  text: lines.join("\n"),
                  description: `team-dispatch 回执：${target} ${result.state ?? ""}`,
                })
              }
              // 记忆钩子载荷（完成/失败共用形状）。
              const hookPayload = (extra: Record<string, any>) => ({
                project: target,
                kind: teamName ? "team" : "project",
                // T16：title 只是兜底；remember.mjs 会跳过模板头，从 prompt/任务句重新取。
                title: prompt.split(/\r?\n/)[0].slice(0, 40),
                prompt: rawPrompt,
                startedAt: new Date(started).toISOString(),
                workdir: directory,
                recall: recallInfo,
                ...extra,
              })
              const waitMode = a.wait !== false
              try {
                if (waitMode) {
                  const locked = await withDispatchLock(key, async () => {
                    const sessionID = await spawnSession()
                    return collectResult(sessionID)
                  })
                  fireMemoryHook(hubDir!, (ctx as any).options, {
                    ...hookPayload({
                      sessionID: locked.value.sessionID,
                      agent,
                      state: locked.value.state,
                      text: String(locked.value.text || ""),
                      error: String(locked.value.error || ""),
                      outputPath: locked.value.outputPath || "",
                      source: locked.value.sessionID ? `dispatch:${locked.value.sessionID}` : "",
                    }),
                  })
                  return { ...locked.value, queuedMs: locked.waitedMs }
                }
                // 异步：会话建好即回执；运行期进后台串行链（同 key 互斥），完成后推回本会话。
                const locked = await withDispatchLock(key, spawnSession)
                const sessionID = locked.value
                void chainWatcher(key, async () => {
                  try {
                    const result = await collectResult(sessionID)
                    fireMemoryHook(hubDir!, (ctx as any).options, {
                      ...hookPayload({
                        sessionID,
                        agent,
                        state: result.state,
                        text: String(result.text || ""),
                        error: String(result.error || ""),
                        outputPath: result.outputPath || "",
                        source: `dispatch:${sessionID}`,
                      }),
                    })
                    try {
                      await pushReceipt(sessionID, result)
                    } catch (e) {
                      appendHookError(hubDir!, `回执推送失败 ${target}：${String(e)}`)
                    }
                  } catch (e) {
                    appendHookError(hubDir!, `异步收账失败 ${target}：${String((e as any)?.stack || e)}`)
                    fireMemoryHook(hubDir!, (ctx as any).options, {
                      ...hookPayload({
                        sessionID,
                        agent,
                        state: "failed",
                        text: String(e),
                        source: `dispatch:${sessionID}`,
                      }),
                    })
                    try {
                      await pushReceipt(sessionID, { state: "failed", elapsedMs: 0, error: String(e), text: "" })
                    } catch {}
                  }
                })
                return {
                  target,
                  kind: teamName ? "team" : "project",
                  sessionID,
                  agent,
                  model,
                  resumed: Boolean(task.sessionID),
                  format: task.format || "text",
                  state: "dispatched",
                  queuedMs: locked.waitedMs,
                  recall: recallInfo,
                  note: "后台运行中；完成后回执会作为合成消息自动回到本会话（含 sessionID）。也可随时用 sessionID 续聊查询进度。",
                }
              } catch (e) {
                fireMemoryHook(hubDir!, (ctx as any).options, {
                  ...hookPayload({
                    sessionID: String(task.sessionID || ""),
                    agent,
                    state: "failed",
                    text: String(e),
                    source: task.sessionID ? `dispatch:${task.sessionID}` : "",
                  }),
                })
                return {
                  target,
                  kind: teamName ? "team" : "project",
                  agent,
                  model,
                  state: "failed",
                  elapsedMs: Date.now() - started,
                  queuedMs: 0,
                  recall: recallInfo,
                  error: String(e),
                }
              }
            })

            return {
              content: JSON.stringify(
                { totalMs: Date.now() - startedAll, concurrency, results },
                null,
                2,
              ),
            }
          },
        })
      })
      cleanups.push(() => toolReg.dispose())
    }

    // —— 2) RPC：GUI 数据通道（hub location 与 options.hub 指定的 location 都注册）——
    if (hubDir) {
      const rpcReg = await ctx.rpc.register(TeamKit, {
        registry: async () => {
          const r = await readRegistry(hubDir!)
          return r.ok ? (r.value as any) : {}
        },
        status: async () => {
          const r = await readRegistry(hubDir!)
          if (!r.ok) return { projects: [] }
          const projects = await Promise.all(
            Object.entries(r.value.projects).map(async ([name, p]) => {
              let mcp: { name: string; disabled: boolean }[] = []
              let skills: string[] = []
              let projectModel: string | null = null
              try {
                const cfg = JSON.parse(
                  await readFile(join(p.directory, ".opencode", "opencode.json"), "utf8"),
                )
                if (typeof cfg?.model === "string" && cfg.model.trim()) projectModel = cfg.model.trim()
                const servers = cfg?.mcp?.servers ?? {}
                mcp = Object.entries(servers).map(([n, s]: any) => ({
                  name: n,
                  disabled: !!s?.disabled,
                }))
              } catch {}
              try {
                const entries = await readdir(join(p.directory, ".opencode", "skills"), {
                  withFileTypes: true,
                })
                skills = entries.filter((e) => e.isDirectory()).map((e) => e.name)
              } catch {}
              return {
                name,
                directory: p.directory,
                description: p.description,
                capabilities: p.capabilities ?? [],
                mcp,
                skills,
                model: p.model ?? null,
                projectModel,
                // 生效模型：项目配置优先，其次注册表；两者都没有则为 null（派发会直接报错）
                effectiveModel: projectModel ?? p.model ?? null,
              }
            }),
          )
          return { projects } as any
        },
        sessions: async () => {
          try {
            const r = await readRegistry(hubDir!)
            const dirs = new Set<string>([hubDir!])
            if (r.ok) {
              for (const p of Object.values(r.value.projects)) {
                if (!p?.directory) continue
                const abs = /^[A-Za-z]:[\\/]/.test(p.directory) || p.directory.startsWith("/")
                  ? p.directory
                  : join(hubDir!, p.directory)
                dirs.add(abs)
              }
            }
            const pages: any[] = []
            // 全局列表（可能包含跨项目会话；部分版本会排除 archived）
            try {
              pages.push(await ctx.session.list({ limit: 200 } as any))
            } catch {}
            for (const directory of dirs) {
              try {
                pages.push(await ctx.session.list({ directory, limit: 30 } as any))
              } catch {}
            }
            const seen = new Set<string>()
            const items: any[] = []
            for (const page of pages) {
              const rows = page?.data ?? page?.sessions ?? (Array.isArray(page) ? page : [])
              for (const s of rows) {
                if (!s?.id || !s?.title || seen.has(s.id)) continue
                seen.add(s.id)
                items.push(s)
              }
            }
            items.sort((a, b) => (b?.time?.updated ?? b?.time?.created ?? 0) - (a?.time?.updated ?? a?.time?.created ?? 0))
            const sessions = items.slice(0, 20).map((s) => ({
              id: s.id,
              title: s.title,
              outcome: s.outcome ?? "unknown",
              agent: s.agent ?? "",
              model: s?.model ? `${s.model.providerID}/${s.model.id}` : "",
              directory: s?.location?.directory ?? "",
              tokens: s?.tokens?.input ?? 0,
              updated: s?.time?.updated ?? s?.time?.created ?? 0,
              archived: s?.archived ?? null,
            }))
            return { sessions } as any
          } catch {
            return { sessions: [] } as any
          }
        },
        updateProject: async (input: any) => {
          const r = await readRegistry(hubDir!)
          if (!r.ok) return { error: (r as any).error } as any
          const reg = r.value
          const p = reg.projects[input.name as string]
          if (!p) return { error: `项目 ${input.name} 不存在` } as any
          const m = String(input.model ?? "").trim()
          if (m) p.model = m
          else delete p.model
          await writeRegistry(hubDir!, reg)
          return { ok: true, model: m || null } as any
        },
        models: async () => {
          try {
            const { execFile } = await import("node:child_process")
            const { homedir } = await import("node:os")
            // 服务进程的 PATH 不一定包含 opencode，依次尝试显式路径
            const bins = [process.env.OPENCODE_BIN || "opencode", join(homedir(), ".opencode", "bin", "opencode")]
            let lastErr: any = null
            for (const bin of bins) {
              try {
                const out = await new Promise<string>((resolve, reject) => {
                  execFile(bin, ["models"], { timeout: 20000 }, (err, stdout) =>
                    err ? reject(err) : resolve(String(stdout)),
                  )
                })
                const models = out
                  .split("\n")
                  .map((s) => s.trim())
                  .filter(Boolean)
                return { models } as any
              } catch (e: any) {
                lastErr = e
                if (e?.code !== "ENOENT") break
              }
            }
            return { models: [], error: String(lastErr) } as any
          } catch (e) {
            return { models: [], error: String(e) } as any
          }
        },
        updateTeam: async (input: any) => {
          const r = await readRegistry(hubDir!)
          if (!r.ok) return { error: (r as any).error } as any
          const reg = r.value
          const t = input.team as string
          const prev = reg.teams[t]
          const next: { description: string; projects: string[]; model?: string } = {
            description: input.description ?? prev?.description ?? "",
            projects: input.projects as string[],
          }
          if (prev?.model) next.model = prev.model
          if (input.model !== undefined) {
            const m = String(input.model ?? "").trim()
            if (m) next.model = m
            else delete next.model
          }
          reg.teams[t] = next
          await writeRegistry(hubDir!, reg)
          return { ok: true, model: next.model ?? null } as any
        },
        // —— 记忆面板：后端直读记忆库文件，不进会话上下文 ——
        memoryOverview: async () => {
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg) return { configured: false, exists: false, hub: hubDir } as any
          try {
            const data = await memoryOverview(cfg.dir)
            return { ...data, machine: cfg.machine, hub: hubDir } as any
          } catch (e) {
            return { configured: true, exists: true, dir: cfg.dir, machine: cfg.machine, hub: hubDir, error: String(e) } as any
          }
        },
        memoryCard: async (input: any) => {
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg) return { ok: false, error: "记忆库未配置（options.memory.dir）" } as any
          try {
            return (await readCard(cfg.dir, String(input?.path || ""))) as any
          } catch (e) {
            return { ok: false, error: String(e) } as any
          }
        },
        memorySearch: async (input: any) => {
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg) return { hits: [], error: "记忆库未配置（options.memory.dir）" } as any
          try {
            return (await memorySearch(cfg.dir, String(input?.query || ""), Number(input?.limit) || 5)) as any
          } catch (e) {
            return { hits: [], error: String(e) } as any
          }
        },
        memoryApprove: async (input: any) => {
          const cfg = readMemoryConfig(hubDir!, (ctx as any).options)
          if (!cfg) return { ok: false, error: "记忆库未配置（options.memory.dir）" } as any
          try {
            return (await approveDraft(cfg.dir, String(input?.name || ""))) as any
          } catch (e) {
            return { ok: false, error: String(e) } as any
          }
        },
      })
      cleanups.push(() => rpcReg.dispose())
    }

    return () => {
      for (const c of cleanups) void c()
    }
  },
})
