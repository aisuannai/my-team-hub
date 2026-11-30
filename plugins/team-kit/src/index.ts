// team-kit 插件 server part：
//   1) team_registry 工具 + 会话上下文注册表注入（仅在团队 hub location 激活）
//   2) TeamKit RPC（在任何已配置 hub 的 location 注册，供 GUI 面板与外部客户端读取）
//
// hub 解析优先级：options.hub（全局配置显式指定，推荐）> 本 location 的 team/registry.json 自动探测。
// 全局配置示例：
//   "plugins": [{ "package": "<kit绝对路径>/plugins/team-kit", "options": { "hub": "<kit绝对路径>" } }]
import { Plugin } from "@opencode/plugin"
import { TeamKit } from "./rpc.js"
import { join } from "node:path"
import { readFile, readdir, writeFile } from "node:fs/promises"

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
  teams: Record<string, { description?: string; projects: string[] }>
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
            "读写团队项目注册表 team/registry.json。action=list|add|update|remove|model；add/update 需要 name，add 还需要 directory 与 description；model 需要 name 与 model（传空串清除）。",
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
                  "项目默认模型（provider/model，如 opencode-go/deepseek-v4.1-flash）。项目 .opencode/opencode.json 里显式配置的 model 优先；传空串表示清除。",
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
              team: { type: "string", description: "team 键名（配合 projects 使用）" },
              teamDescription: { type: "string", description: "新建/更新 team 时的一句话描述" },
            },
            required: ["action"],
            additionalProperties: false,
          },
          execute: async (rawInput: any) => {
            const a = rawInput as Record<string, any>
            const read = await readRegistry(localDir)
            if (!read.ok) return { content: `读取注册表失败：${read.error}` }
            const reg = read.value
            const name = a.name as string | undefined

            if (a.action === "list") {
              return { content: JSON.stringify(reg, null, 2) }
            }
            if (!name && !a.team) {
              return { content: "错误：该 action 需要 name 参数（或提供 team 更新/删除团队）" }
            }

            // 单独设置/清除项目默认模型：只动 model 字段，避免 update 的必填校验与字段覆盖
            if (a.action === "model") {
              const proj = reg.projects[name!]
              if (!proj) return { content: `错误：项目 ${name} 不存在` }
              if (a.model === undefined) {
                return { content: "错误：action=model 需要 model 参数（传空串表示清除）" }
              }
              const m = String(a.model).trim()
              if (m) proj.model = m
              else delete proj.model
              await writeFile(join(localDir, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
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
              await writeFile(join(localDir, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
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

            await writeFile(join(localDir, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
            return { content: `已更新。当前注册表：\n${JSON.stringify(reg, null, 2)}` }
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
            const page: any = await ctx.session.list({ directory: hubDir!, limit: 12 })
            const items: any[] = page?.data ?? page?.sessions ?? []
            const sessions = items
              .filter((s) => s?.title)
              .slice(0, 10)
              .map((s) => ({
                title: s.title,
                outcome: s.outcome ?? "unknown",
                directory: s?.location?.directory ?? "",
                tokens: s?.tokens?.input ?? 0,
              }))
            return { sessions } as any
          } catch {
            return { sessions: [] } as any
          }
        },
        updateProject: async (input: any) => {
          const r = await readRegistry(hubDir!)
          if (!r.ok) return { error: r.error } as any
          const reg = r.value
          const p = reg.projects[input.name as string]
          if (!p) return { error: `项目 ${input.name} 不存在` } as any
          const m = String(input.model ?? "").trim()
          if (m) p.model = m
          else delete p.model
          await writeFile(join(hubDir!, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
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
          if (!r.ok) return { error: r.error } as any
          const reg = r.value
          const t = input.team as string
          reg.teams[t] = {
            description: input.description ?? reg.teams[t]?.description ?? "",
            projects: input.projects as string[],
          }
          const { writeFile: w } = await import("node:fs/promises")
          await w(join(hubDir!, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
          return { ok: true } as any
        },
      })
      cleanups.push(() => rpcReg.dispose())
    }

    return () => {
      for (const c of cleanups) void c()
    }
  },
})
