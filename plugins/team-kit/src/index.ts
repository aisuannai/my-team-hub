// team-kit 插件 server part：
//   1) team_registry 工具 + 会话上下文注册表注入（仅在团队 hub location 激活）
//   2) TeamKit RPC（在任何已配置 hub 的 location 注册，供 GUI 面板与外部客户端读取）
//
// hub 解析优先级：options.hub（全局配置显式指定，推荐）> 本 location 的 team/registry.json 自动探测。
// 全局配置示例：
//   "plugins": [{ "package": "<kit绝对路径>/plugins/team-kit", "options": { "hub": "<kit绝对路径>" } }]
import { Plugin } from "@opencode/plugin"
import { TeamKit } from "./rpc.js"
import { describeSessionFailure } from "./dispatch-error.mjs"
import { bootstrapHub, findRegisteredProject, readHubMarker } from "./setup.mjs"
import { fetchGoUsage, fetchLocalUsage } from "./usage.mjs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"
import { normalizeModel, parseModelRef, readProjectConfig, resolveModel } from "./model.mjs"
import { appendRunRecord, readRunRecords } from "./runs.mjs"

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
// 等子会话完成 → 结果作为合成消息推回派发会话。链挂在插件进程内，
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

/** 后台链异常日志：写进 .opencode/hub-error.log，失败不影响派发。 */
function appendError(hubDir: string, message: string): void {
  try {
    mkdirSync(join(hubDir, ".opencode"), { recursive: true })
    appendFileSync(join(hubDir, ".opencode", "hub-error.log"), `${new Date().toISOString()} ${message}\n`, "utf8")
  } catch {}
}

// ——— 最近一次派发的工作流（事件驱动，GUI 订阅 workflow 事件重绘）———
type WorkflowNodeState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timeout"
  | "cancelled"
  | "unknown"

interface WorkflowNode {
  id: string
  parentId: string | null
  target: string
  kind: string
  agent: string
  model: string | null
  modelSource: string
  sessionID: string | null
  state: WorkflowNodeState
  startedAt: number
  endedAt: number | null
  elapsedMs: number | null
  error: string | null
  outputPath: string | null
}

interface WorkflowRecord {
  id: string
  hub: string
  startedAt: number
  rootSessionID: string
  nodes: WorkflowNode[]
  sessionIndex: Map<string, string>
}

const workflows = new Map<string, WorkflowRecord>()
const workflowEmitters = new Map<string, (data: any) => void>()
let workflowSeq = 0

function newWorkflow(hubDir: string, rootSessionID: string): WorkflowRecord {
  const wf: WorkflowRecord = {
    id: `wf_${Date.now()}_${++workflowSeq}`,
    hub: hubDir,
    startedAt: Date.now(),
    rootSessionID,
    nodes: [],
    sessionIndex: new Map(),
  }
  workflows.set(hubDir, wf)
  return wf
}

function depthOf(wf: WorkflowRecord, node: WorkflowNode): number {
  let depth = 0
  let cur: WorkflowNode | undefined = node
  const guard = new Set<string>()
  while (cur?.parentId && !guard.has(cur.id)) {
    guard.add(cur.id)
    cur = wf.nodes.find((n) => n.id === cur!.parentId)
    if (cur) depth += 1
  }
  return depth
}

function publicWorkflow(wf: WorkflowRecord) {
  return {
    id: wf.id,
    hub: wf.hub,
    startedAt: wf.startedAt,
    rootSessionID: wf.rootSessionID,
    nodes: wf.nodes.map((n) => ({ ...n, depth: depthOf(wf, n) })),
  }
}

function emitWorkflow(hubDir: string): void {
  const wf = workflows.get(hubDir)
  const emit = workflowEmitters.get(hubDir)
  if (!wf || !emit) return
  try {
    emit(publicWorkflow(wf))
  } catch {}
}

function nodeBySession(wf: WorkflowRecord, sessionID: string): WorkflowNode | undefined {
  const id = wf.sessionIndex.get(sessionID)
  return id ? wf.nodes.find((n) => n.id === id) : undefined
}

function addWorkflowNode(hubDir: string, wf: WorkflowRecord, node: WorkflowNode): void {
  wf.nodes.push(node)
  if (node.sessionID) wf.sessionIndex.set(node.sessionID, node.id)
  emitWorkflow(hubDir)
}

function updateWorkflowNode(
  hubDir: string,
  wf: WorkflowRecord,
  nodeId: string,
  patch: Partial<WorkflowNode>,
): void {
  const node = wf.nodes.find((n) => n.id === nodeId)
  if (!node) return
  Object.assign(node, patch)
  if (node.sessionID) wf.sessionIndex.set(node.sessionID, node.id)
  if (node.endedAt && node.startedAt) node.elapsedMs = Math.max(0, node.endedAt - node.startedAt)
  emitWorkflow(hubDir)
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
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const templateDir = join(packageRoot, "templates", "hub")

    const cleanups: Array<() => Promise<void> | void> = []
    let hubActivated = false
    let rpcActivated = false

    // 每次调用时重新判断：目录可以在会话中途由 /team/setup 变成 hub
    const resolveHub = async (): Promise<string | undefined> => {
      if (await isHub(localDir)) return localDir
      const marked = readHubMarker(localDir)
      if (marked && (await isHub(marked))) return marked
      if (optionHub && (await isHub(optionHub))) return optionHub
      return undefined
    }

    const pathKey = (p: string) =>
      process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p)
    // 目标目录是否已经是某个 hub 登记在册的子项目
    const registeredProject = async (
      dir: string,
    ): Promise<{ hub: string; name: string } | undefined> => {
      const marked = readHubMarker(dir)
      if (marked && (await isHub(marked))) return { hub: marked, name: "(已登记子项目)" }
      const hub = await resolveHub()
      if (!hub || pathKey(hub) === pathKey(dir)) return undefined
      return findRegisteredProject(hub, dir) ?? undefined
    }

    // —— 1) hub 专属能力：注册表注入 + 结构化管理工具（只在 hub location）——
    async function activateHub() {
      if (hubActivated) return
      hubActivated = true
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
      })
      cleanups.push(() => hookReg.dispose())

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
              // 子项目侧留一张归属卡：插件据此识别“我是哪个 hub 的项目”，并阻止再初始化成 hub
              try {
                const abs =
                  /^[A-Za-z]:[\\/]/.test(a.directory) || a.directory.startsWith("/")
                    ? a.directory
                    : resolve(localDir, a.directory)
                await mkdir(join(abs, ".opencode"), { recursive: true })
                await writeFile(
                  join(abs, ".opencode", "team-hub.json"),
                  JSON.stringify({ hub: localDir }, null, 2) + "\n",
                  "utf8",
                )
                const gi = join(abs, ".opencode", ".gitignore")
                let text = ""
                try {
                  text = await readFile(gi, "utf8")
                } catch {}
                if (!text.includes("team-hub.json")) {
                  await writeFile(
                    gi,
                    text + (text && !text.endsWith("\n") ? "\n" : "") + "team-hub.json\n",
                    "utf8",
                  )
                }
              } catch {}
            } else if (name && a.action === "remove") {
              if (!reg.projects[name]) return { content: `错误：项目 ${name} 不存在` }
              const removed = reg.projects[name]
              delete reg.projects[name]
              for (const t of Object.values(reg.teams)) {
                t.projects = t.projects.filter((p) => p !== name)
              }
              try {
                const abs =
                  /^[A-Za-z]:[\\/]/.test(removed.directory) || removed.directory.startsWith("/")
                    ? removed.directory
                    : resolve(localDir, removed.directory)
                await unlink(join(abs, ".opencode", "team-hub.json"))
              } catch {}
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

            // 工作流：来自 hub 的新派发重置「最近一次」；来自既有节点的嵌套派发挂到父节点下。
            // 父会话既不是当前工作流根、也不是其中节点（例如旧工作流残留）时，不劫持「最近一次」，挂到当前根下。
            let current = workflows.get(localDir)
            let parentNode = current && parentSessionID ? nodeBySession(current, parentSessionID) : undefined
            if (!current || !parentSessionID || parentSessionID === current.rootSessionID) {
              current = newWorkflow(localDir, parentSessionID)
              parentNode = undefined
            }
            const workflow = current

            const results = await mapLimit(tasks, concurrency, async (task: any) => {
              const started = Date.now()
              const teamName = String(task.team || "")
              const projectName = String(task.project || "")
              const target = teamName || projectName
              let directory = ""
              let agent = ""
              let registryModel: string | undefined
              if (teamName) {
                const team = reg.teams?.[teamName]
                if (!team) {
                  return { target, kind: "team", state: "failed", elapsedMs: 0, error: `团队 ${teamName} 未登记` }
                }
                directory = localDir
                agent = String(task.agent || `team/${teamName}`)
                registryModel = team.model
              } else if (projectName) {
                const project = reg.projects[projectName]
                if (!project) {
                  return { target, kind: "project", state: "failed", elapsedMs: 0, error: `项目 ${projectName} 未登记` }
                }
                directory = /^[A-Za-z]:[\\/]/.test(project.directory)
                  ? project.directory
                  : resolve(localDir, project.directory)
                agent = String(task.agent || project.workerAgent || "worker")
                registryModel = project.model
              } else {
                return { target: "", kind: "unknown", state: "failed", elapsedMs: 0, error: "每个 task 需要 project 或 team" }
              }
              // 与 CLI 共用同一套解析：任务参数 > 项目/hub 配置 > registry。
              const resolved = resolveModel({
                mode: teamName ? "team" : "project",
                projectDir: teamName ? localDir : directory,
                hubDir: localDir,
                registryModel,
                override: task.model,
              })
              const model = resolved.model || null
              const modelSource = resolved.source
              const nodeId = `${workflow.id}_n${workflow.nodes.length + 1}`
              addWorkflowNode(localDir, workflow, {
                id: nodeId,
                parentId: parentNode?.id ?? null,
                target,
                kind: teamName ? "team" : "project",
                agent,
                model,
                modelSource,
                sessionID: null,
                state: "queued",
                startedAt: Date.now(),
                endedAt: null,
                elapsedMs: null,
                error: null,
                outputPath: null,
              })
              const modelRef = parseModelRef(model || undefined)
              // 模型兜底：新建会话没解析到模型时拒绝创建——裸会话会回落全局默认模型，
              // 在被地区封锁的链路上曾整批 403（RegionError）。续聊（sessionID）不需要模型。
              if (!task.sessionID && !modelRef) {
                const error = `未解析到模型（任务参数 / ${
                  teamName ? "hub 配置" : "项目 .opencode 配置"
                } / registry 均为空）：请在 registry 配 model，或在该项目 .opencode/opencode.json 配 model，或在任务里传 tasks[].model`
                updateWorkflowNode(localDir, workflow, nodeId, { state: "failed", endedAt: Date.now(), error })
                return {
                  target,
                  kind: teamName ? "team" : "project",
                  agent,
                  model,
                  modelSource,
                  state: "failed",
                  elapsedMs: 0,
                  error,
                }
              }
              let prompt = String(task.prompt || "")
              if (task.format === "json") {
                prompt += "\n\n只输出一个合法 JSON 对象，不要 Markdown 代码围栏，不要解释。"
              } else if (task.format === "patch") {
                prompt += "\n\n只输出 unified diff（从 ---/+++ 或 diff --git 开始），不要 Markdown 代码围栏，不要修改文件。"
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
                  modelSource,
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
              // 运行记录：与 CLI 写同一份 team/dispatch-out/runs.jsonl（best-effort）。
              const recordRun = (sessionID: string, result: any, extra: any = {}) =>
                appendRunRecord(localDir, {
                  mode: teamName ? "team" : "project",
                  target,
                  agent,
                  model,
                  modelSource,
                  sessionID: sessionID || null,
                  state: result.state,
                  elapsedMs: result.elapsedMs ?? 0,
                  queuedMs: result.queuedMs ?? extra.queuedMs ?? 0,
                  timeoutMs: timeoutMs || 0,
                  error: result.error ?? null,
                  outputPath: result.outputPath ?? null,
                  bytes: result.textBytes ?? 0,
                }).catch(() => {})
              const waitMode = a.wait !== false
              try {
                if (waitMode) {
                  const locked = await withDispatchLock(key, async () => {
                    const sessionID = await spawnSession()
                    updateWorkflowNode(localDir, workflow, nodeId, {
                      sessionID,
                      state: "running",
                      startedAt: Date.now(),
                    })
                    return collectResult(sessionID)
                  })
                  const result = { ...locked.value, queuedMs: locked.waitedMs }
                  updateWorkflowNode(localDir, workflow, nodeId, {
                    state: (result.state as WorkflowNodeState) ?? "unknown",
                    endedAt: Date.now(),
                    error: result.error ?? null,
                    outputPath: result.outputPath ?? null,
                  })
                  void recordRun(result.sessionID, result, { queuedMs: locked.waitedMs })
                  return result
                }
                // 异步：会话建好即回执；运行期进后台串行链（同 key 互斥），完成后推回本会话。
                const locked = await withDispatchLock(key, spawnSession)
                const sessionID = locked.value
                updateWorkflowNode(localDir, workflow, nodeId, {
                  sessionID,
                  state: "running",
                  startedAt: Date.now(),
                })
                // 先落一条「已派发」，让 GUI/team-status 在任务跑完前就能看到它。
                void recordRun(sessionID, { state: "dispatched", elapsedMs: 0 }, { queuedMs: locked.waitedMs })
                void chainWatcher(key, async () => {
                  try {
                    const result = await collectResult(sessionID)
                    updateWorkflowNode(localDir, workflow, nodeId, {
                      state: (result.state as WorkflowNodeState) ?? "unknown",
                      endedAt: Date.now(),
                      error: result.error ?? null,
                      outputPath: result.outputPath ?? null,
                    })
                    void recordRun(sessionID, result, { queuedMs: locked.waitedMs })
                    try {
                      await pushReceipt(sessionID, result)
                    } catch (e) {
                      appendError(localDir, `回执推送失败 ${target}：${String(e)}`)
                    }
                  } catch (e) {
                    appendError(localDir, `异步收账失败 ${target}：${String((e as any)?.stack || e)}`)
                    updateWorkflowNode(localDir, workflow, nodeId, {
                      state: "failed",
                      endedAt: Date.now(),
                      error: String(e),
                    })
                    void recordRun(
                      sessionID,
                      { state: "failed", elapsedMs: 0, error: String(e) },
                      { queuedMs: locked.waitedMs },
                    )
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
                  modelSource,
                  resumed: Boolean(task.sessionID),
                  format: task.format || "text",
                  state: "dispatched",
                  queuedMs: locked.waitedMs,
                  note: "后台运行中；完成后回执会作为合成消息自动回到本会话（含 sessionID）。也可随时用 sessionID 续聊查询进度。",
                }
              } catch (e) {
                const failed = {
                  target,
                  kind: teamName ? "team" : "project",
                  agent,
                  model,
                  modelSource,
                  state: "failed",
                  elapsedMs: Date.now() - started,
                  queuedMs: 0,
                  error: String(e),
                }
                updateWorkflowNode(localDir, workflow, nodeId, {
                  state: "failed",
                  endedAt: Date.now(),
                  error: String(e),
                })
                void recordRun("", failed)
                return failed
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

    // —— 2) RPC：GUI 数据通道（每个 location 都注册，方法内再解析当前 hub）——
    async function activateRpc() {
      if (rpcActivated) return
      rpcActivated = true
      const rpcReg = await ctx.rpc.register(TeamKit, {
        setup: async () => {
          const member = await registeredProject(localDir)
          if (member) {
            return {
              ok: false,
              hubDir: localDir,
              created: [],
              skipped: [],
              warnings: [],
              error: `${localDir} 已登记为 hub ${member.hub} 的子项目（${member.name}），不能再单独初始化成 hub。先 /team/remove-project ${member.name} 再试。`,
            } as any
          }
          const result = bootstrapHub({ hubDir: localDir, templateDir })
          if (result.ok && !result.alreadyHub) {
            await reloadConfig()
            await activateHub()
          }
          return result as any
        },
        where: async () => {
          const hub = await resolveHub()
          return {
            directory: localDir,
            isHub: await isHub(localDir),
            hub: hub ?? null,
            fallback: hub && hub !== localDir ? hub : null,
            member: (await registeredProject(localDir)) ?? null,
          } as any
        },
        usage: async () => {
          const [plan, local] = await Promise.all([fetchGoUsage(), fetchLocalUsage()])
          return { plan, local, fetchedAt: Date.now() } as any
        },
        registry: async () => {
          const dir = await resolveHub()
          if (!dir) return {} as any
          const r = await readRegistry(dir)
          return r.ok ? (r.value as any) : {}
        },
        status: async () => {
          const dir = await resolveHub()
          if (!dir) return { projects: [] } as any
          const r = await readRegistry(dir)
          if (!r.ok) return { projects: [] }
          const projects = await Promise.all(
            Object.entries(r.value.projects).map(async ([name, p]) => {
              // 与派发同一套目录解析与模型解析，避免 GUI 显示 A、派发用 B。
              const projectDir =
                /^[A-Za-z]:[\\/]/.test(p.directory) || p.directory.startsWith("/")
                  ? p.directory
                  : resolve(dir, p.directory)

              const cfg = readProjectConfig(projectDir)
              const projectModel = cfg.ok ? normalizeModel(cfg.value?.model) : ""

              const resolved = resolveModel({
                mode: "project",
                projectDir,
                hubDir: dir,
                registryModel: p.model,
              })

              let mcp: { name: string; disabled: boolean }[] = []
              let skills: string[] = []
              try {
                const servers = cfg.ok ? (cfg.value?.mcp?.servers ?? {}) : {}
                mcp = Object.entries(servers).map(([n, s]: any) => ({
                  name: n,
                  disabled: !!s?.disabled,
                }))
              } catch {}
              try {
                const entries = await readdir(join(projectDir, ".opencode", "skills"), {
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
                projectModel: projectModel || null,
                // 生效模型：任务参数 > registry（hub 选定）> 项目配置；都没有则为 null（派发会直接报错）
                effectiveModel: resolved.model || null,
                modelSource: resolved.source,
              }
            }),
          )
          return { projects } as any
        },
        workflow: async () => {
          const wf = workflows.get(localDir)
          if (wf) return { workflow: publicWorkflow(wf) } as any
          // 进程重启后没有内存工作流：用最近一条运行记录兜底成单节点
          const hub = await resolveHub()
          if (!hub) return { workflow: null } as any
          try {
            const rows = await readRunRecords(hub, 1)
            const rec = rows[0]
            if (rec) {
              const ended = rec.ts ? Date.parse(rec.ts) : Date.now()
              const started = Number(rec.elapsedMs) > 0 ? ended - Number(rec.elapsedMs) : ended
              return {
                workflow: {
                  id: `run_${rec.ts || ended}`,
                  hub,
                  startedAt: started,
                  rootSessionID: "",
                  nodes: [
                    {
                      id: "run_1",
                      parentId: null,
                      depth: 0,
                      target: rec.target || "",
                      kind: rec.mode || "",
                      agent: rec.agent || "",
                      model: rec.model || null,
                      modelSource: rec.modelSource || "",
                      sessionID: rec.sessionID || null,
                      state: rec.state || "unknown",
                      startedAt: started,
                      endedAt: ended,
                      elapsedMs: Number(rec.elapsedMs) || null,
                      error: rec.error || null,
                      outputPath: rec.outputPath || null,
                    },
                  ],
                },
              } as any
            }
          } catch {}
          return { workflow: null } as any
        },
        runs: async () => {
          // 派发记录：runs.jsonl 优先，兼容旧的 status.json（CLI 后台任务在跑完前也能看到 running）
          const merged = new Map<string, any>()
          const legacyDir = process.env.TEAM_DISPATCH_LOG_DIR || join(tmpdir(), "opencode", "dispatch")
          try {
            for (const name of await readdir(legacyDir)) {
              if (!name.endsWith(".status.json")) continue
              try {
                const s = JSON.parse(await readFile(join(legacyDir, name), "utf8"))
                if (!s?.state) continue
                const key = s.sessionID || `${s.startedAt || ""}|${s.project || ""}|${s.state}`
                merged.set(key, {
                  ts: s.endedAt || s.startedAt || "",
                  mode: s.mode || "",
                  target: s.project || "",
                  agent: s.agent || "",
                  model: s.model || "",
                  modelSource: s.modelSource || "",
                  sessionID: s.sessionID || null,
                  state: s.state,
                  elapsedMs:
                    s.endedAt && s.startedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : 0,
                  queuedMs: 0,
                  error: s.error || null,
                  outputPath: null,
                  log: s.log || "",
                  legacy: true,
                })
              } catch {}
            }
          } catch {}
          try {
            const hub = await resolveHub()
            if (hub) {
              for (const rec of await readRunRecords(hub, 200)) {
                const key = rec.sessionID || `${rec.ts}|${rec.target}|${rec.state}`
                merged.set(key, rec)
              }
            }
          } catch {}
          const runs = [...merged.values()]
            .filter((r) => r && r.ts)
            .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
            .slice(0, 30)
          return { runs } as any
        },
        sessions: async () => {
          try {
            const hub = await resolveHub()
            const base = hub ?? localDir
            const r = await readRegistry(base)
            const dirs = new Set<string>([base])
            if (r.ok) {
              for (const p of Object.values(r.value.projects)) {
                if (!p?.directory) continue
                const abs = /^[A-Za-z]:[\\/]/.test(p.directory) || p.directory.startsWith("/")
                  ? p.directory
                  : join(base, p.directory)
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
          const hub = await resolveHub()
          if (!hub) return { error: "当前目录不是团队 hub：请先运行 /team/setup" } as any
          const r = await readRegistry(hub)
          if (!r.ok) return { error: (r as any).error } as any
          const reg = r.value
          const p = reg.projects[input.name as string]
          if (!p) return { error: `项目 ${input.name} 不存在` } as any
          const m = String(input.model ?? "").trim()
          if (m) p.model = m
          else delete p.model
          await writeRegistry(hub, reg)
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
          const hub = await resolveHub()
          if (!hub) return { error: "当前目录不是团队 hub：请先运行 /team/setup" } as any
          const r = await readRegistry(hub)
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
          await writeRegistry(hub, reg)
          return { ok: true, model: next.model ?? null } as any
        },
      })
      cleanups.push(() => rpcReg.dispose())

      // 事件出口：任何工作流变化都推一版完整快照给 GUI
      workflowEmitters.set(localDir, (data) => {
        void Promise.resolve(rpcReg.events.emit("workflow", data as any)).catch(() => {})
      })
      cleanups.push(() => {
        workflowEmitters.delete(localDir)
      })

      // 订阅会话执行事件，把子会话状态映射到工作流节点（事件驱动，不做轮询）
      const workflowEvents = new AbortController()
      cleanups.push(() => workflowEvents.abort())
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: workflowEvents.signal }) as any) {
            const stateMap: Record<string, WorkflowNodeState> = {
              "session.execution.started": "running",
              "session.execution.succeeded": "succeeded",
              "session.execution.failed": "failed",
              "session.execution.interrupted": "cancelled",
            }
            const state = stateMap[String((event as any)?.type || "")]
            if (!state) continue
            const sid = String((event as any)?.data?.sessionID || "")
            if (!sid) continue
            const wf = workflows.get(localDir)
            const node = wf ? nodeBySession(wf, sid) : undefined
            if (!wf || !node) continue
            updateWorkflowNode(localDir, wf, node.id, {
              state,
              ...(state === "running" ? {} : { endedAt: Date.now() }),
            })
          }
        } catch {}
      })()
    }

    async function reloadConfig() {
      for (const reload of [ctx.agent.reload, ctx.command.reload, ctx.skill.reload]) {
        try {
          await reload()
        } catch {}
      }
    }

    // —— 3) 全局 setup 命令：任意目录都能初始化成 hub ——
    const setupReg = await ctx.command.transform((editor) => {
      editor.add({
        name: "team/setup",
        description: "把当前目录（或指定目录）初始化为团队 hub：/team/setup [目录]",
        execute: async (input: any) => {
          const arg = String(input?.prompt?.text ?? "").trim().replace(/^["']|["']$/g, "")
          const targetDir = arg ? resolve(localDir, arg) : localDir
          const member = await registeredProject(targetDir)
          const result: any = member
            ? {
                ok: false,
                hubDir: targetDir,
                created: [],
                skipped: [],
                warnings: [],
                error: `${targetDir} 已登记为 hub ${member.hub} 的子项目（${member.name}），不能再单独初始化成 hub。先 /team/remove-project ${member.name} 再试。`,
              }
            : bootstrapHub({ hubDir: targetDir, templateDir })
          if (result.ok && !result.alreadyHub && targetDir === localDir) {
            await reloadConfig()
            await activateHub()
          }
          const warnings = Array.isArray(result.warnings) && result.warnings.length
            ? ["", "注意：", ...result.warnings.map((w: string) => `- ${w}`)]
            : []
          const text = result.ok
            ? result.alreadyHub
              ? `${targetDir} 已经是团队 hub。`
              : [
                  `已把 ${targetDir} 初始化为团队 hub。`,
                  `写入 ${result.created.length} 个文件，跳过 ${result.skipped.length} 个已存在文件。`,
                  "",
                  "下一步：",
                  targetDir === localDir
                    ? "1. 重启 OpenCode（或重开此目录），让 orchestrator 与 /team 命令生效"
                    : `1. 用 OpenCode 打开 ${targetDir}，让 orchestrator 与 /team 命令生效`,
                  "2. /team/add-project <你的项目路径> 接入子项目",
                  "3. /team/new <团队名> <项目...> 建团队头",
                  "4. /team/verify 验收",
                  ...warnings,
                ].join("\n")
            : [`初始化失败：${result.error}`, result.nestedHub ? `上级 hub：${result.nestedHub}` : ""]
                .filter(Boolean)
                .join("\n")
          if (input?.sessionID) {
            try {
              await ctx.session.synthetic({
                sessionID: input.sessionID,
                text,
                description: result.ok ? "team setup" : "team setup failed",
              })
            } catch {}
          }
        },
      })
    })
    cleanups.push(() => setupReg.dispose())

    // 启动时按当前状态激活；/team/setup 与 RPC setup 可补激活
    if (await isHub(localDir)) await activateHub()
    await activateRpc()

    return () => {
      for (const c of cleanups) void c()
    }
  },
})
