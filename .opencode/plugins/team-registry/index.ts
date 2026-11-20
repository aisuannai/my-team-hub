// team-registry：多 agent 团队的注册表管理插件
// 职责边界（与 commands/skill 分层）：
//   本插件只管"数据与状态"——读写 team/registry.json、把注册表注入会话上下文。
//   流程知识（怎么接入项目等）在 .opencode/commands/team/ 与 skills/team-ops。
import { Plugin } from "@opencode/plugin"
import { join } from "node:path"
import { readFile, writeFile } from "node:fs/promises"

const REGISTRY_REL = join("team", "registry.json")

interface RegistryProject {
  directory: string
  description: string
  workerAgent?: string
  capabilities?: string[]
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

export default Plugin.define({
  id: "team-registry",
  async setup(ctx) {
    const dir = ctx.location.directory

    // 1) 把注册表动态注入本 location 的每个会话上下文（每次模型请求时读取，改了立即生效）
    const hookReg = await ctx.session.hook("context", async (event: any) => {
      const result = await readRegistry(dir)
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

    // 2) 结构化管理工具，agent 不再手改 JSON
    const toolReg = await ctx.tool.transform((editor) => {
      editor.namespace({ name: "team", description: "多 agent 团队管理" })
      editor.add({
        name: "registry",
        description:
          "读写团队项目注册表 team/registry.json。action=list|add|update|remove；add/update 需要 name，add 还需要 directory 与 description。",
        options: { namespace: "team", codemode: true },
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "add", "update", "remove"] },
            name: { type: "string", description: "项目或 team 的键名" },
            directory: { type: "string", description: "add/update 项目时：项目目录（用 / 分隔）" },
            description: { type: "string", description: "add/update 项目时：能力简介卡" },
            workerAgent: { type: "string", description: "add/update 项目时：worker agent ID" },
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
          },
          required: ["action"],
          additionalProperties: false,
        },
        execute: async (rawInput: any) => {
          const a = rawInput as Record<string, any>
          const read = await readRegistry(dir)
          if (!read.ok) return { content: `读取注册表失败：${read.error}` }
          const reg = read.value
          const name = a.name as string | undefined

          if (a.action === "list") {
            return { content: JSON.stringify(reg, null, 2) }
          }

          if (!name) return { content: "错误：该 action 需要 name 参数" }

          if (a.action === "add" || a.action === "update") {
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
          } else if (a.action === "remove") {
            if (!reg.projects[name]) return { content: `错误：项目 ${name} 不存在` }
            delete reg.projects[name]
            for (const t of Object.values(reg.teams)) {
              t.projects = t.projects.filter((p) => p !== name)
            }
          } else {
            return { content: `错误：未知 action ${a.action}` }
          }

          if (a.team && a.projects) {
            if (!reg.teams[a.team]) {
              reg.teams[a.team] = { description: "", projects: a.projects }
            } else {
              reg.teams[a.team].projects = a.projects
            }
          }

          await writeFile(join(dir, REGISTRY_REL), JSON.stringify(reg, null, 2) + "\n", "utf8")
          return { content: `已更新。当前注册表：\n${JSON.stringify(reg, null, 2)}` }
        },
      })
    })

    return () => {
      void hookReg.dispose()
      void toolReg.dispose()
    }
  },
})
