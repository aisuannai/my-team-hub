import { For, Show, createEffect, createResource, createSignal, onCleanup } from "solid-js"
import { dialog, shell } from "electron"
import { Schema } from "effect"
import { ComposerPill, Ipc, MenuItem, Panel, Plugin } from "@opencode/plugin/gui"
import { TeamKit } from "./rpc"

// main 进程提供的原生目录选择框（Electron dialog），窗口通过 ctx.main 调用
const PickDir = Ipc.define({
  id: "team-kit.pickdir",
  methods: {
    pick: { output: Schema.String },
  },
})

// main 进程用系统默认程序打开文件（空态里链到 INSTALL 说明用）
const OpenPath = Ipc.define({
  id: "team-kit.openpath",
  methods: {
    open: { input: Schema.String, output: Schema.Boolean },
  },
})

const UI = {
  base: "var(--v2-text-text-base, inherit)",
  muted: "var(--v2-text-text-muted, rgba(128,128,128,0.9))",
  faint: "var(--v2-text-text-faint, rgba(128,128,128,0.62))",
  accent: "var(--v2-text-text-accent, #7dd3fc)",
  success: "var(--v2-state-fg-success, #4ade80)",
  warning: "var(--v2-state-fg-warning, #fbbf24)",
  danger: "var(--v2-state-fg-danger, #f87171)",
  border: "var(--v2-border-border-base, rgba(128,128,128,0.32))",
  borderMuted: "var(--v2-border-border-muted, rgba(128,128,128,0.2))",
  layer1: "var(--v2-background-bg-layer-01, rgba(128,128,128,0.06))",
  layer2: "var(--v2-background-bg-layer-02, rgba(128,128,128,0.12))",
  hover: "var(--v2-overlay-simple-overlay-hover, rgba(128,128,128,0.12))",
  accentBg: "var(--v2-background-bg-accent, rgba(56,189,248,0.16))",
  font: "var(--v2-font-family-sans, inherit)",
} as const

const btn = {
  cursor: "pointer",
  border: `1px solid ${UI.border}`,
  background: "transparent",
  color: UI.base,
  "border-radius": "6px",
  padding: "3px 9px",
  "font-size": "11px",
  "line-height": "1.4",
} as const

const btnSubtle = { ...btn, border: "1px solid transparent", color: UI.muted } as const
const btnPrimary = { ...btn, background: UI.layer2, border: `1px solid ${UI.border}` } as const
const btnDanger = { ...btnSubtle, color: UI.danger } as const

/** 记忆库长报告被截断时，remember.mjs 会追加一行「> 全文见 inbox/xxx.md」；这里识别并剥离它。 */
const FULL_TEXT_LINE = /^[>\s]*全文见\s+(\S+\.md)\s*$/m
function fullTextRef(text?: string) {
  const m = String(text || "").match(FULL_TEXT_LINE)
  return m ? m[1] : ""
}
function stripFullTextLine(text?: string) {
  return String(text || "").replace(FULL_TEXT_LINE, "").replace(/\n{3,}/g, "\n\n").trimEnd()
}

function timeAgo(ms: number) {
  if (!ms) return ""
  const d = Date.now() - ms
  if (d < 60_000) return "刚刚"
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`
  return `${Math.floor(d / 86_400_000)} 天前`
}

function dirName(path: string) {
  const parts = String(path || "").split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ""
}

function callRefetch(r: any) {
  return typeof r === "function" ? r() : r?.refetch?.()
}

function errText(e: any) {
  return e?.message ? `${e.message} | ${JSON.stringify(e).slice(0, 300)}` : JSON.stringify(e)
}

export default Plugin.define({
  setup(ctx) {
    const tab = {
      id: "main",
      get title() {
        return "Team"
      },
      closable: "compact" as const,
      fallback: true,
    }

    // 面板 tab 的布局 key 是 <plugin id>:<tab id>（tab id 为 "main"，不是 panel id）
    const openPanel = () => {
      const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
      if (session) ctx.layout.open(`${ctx.id}:main`, session, { tab: "select" })
    }

    // 侧边 + 菜单启动器
    ctx.add(MenuItem, () => ({
      menu: "session.panel" as const,
      id: "team",
      title: "Team 面板",
      icon: "folder" as const,
      run: openPanel,
    }))

    ctx.add(Panel, {
      id: "team",
      region: "side",
      list: () => [tab],
      render: (props) => <TeamView client={ctx.client} getSession={() => props.session} />,
    })

    // 记忆面板：与 Team 面板并列的独立页签。只「打开时初载 + 手动刷新」，无任何自动刷新。
    const memTab = {
      id: "memory",
      title: "记忆",
      closable: "compact" as const,
      fallback: false,
    }
    const openMemory = () => {
      const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
      if (session) ctx.layout.open(`${ctx.id}:memory`, session, { tab: "select" })
    }
    ctx.add(MenuItem, () => ({
      menu: "session.panel" as const,
      id: "memory",
      title: "记忆面板",
      icon: "brain" as const,
      run: openMemory,
    }))
    ctx.add(Panel, {
      id: "memory",
      region: "side",
      list: () => [memTab],
      render: () => <MemoryView client={ctx.client} />,
    })

    // 作曲框上方的团队药丸
    const [pillReg, pillRefetch] = createResource<any>(async () => {
      try {
        return await ctx.client.rpc(TeamKit).registry({})
      } catch {
        return undefined
      }
    })

    ctx.add(ComposerPill, {
      id: "team",
      show: () => {
        const r = pillReg()
        if (!r || !r.projects) return undefined
        const rows = Object.entries(r.projects).map(([k, v]: any) => ({
          id: k,
          label: k,
          detail: v.directory,
          run: openPanel,
        }))
        return {
          icon: "folder" as const,
          label: `Team · ${rows.length} 项目`,
          title: "团队项目",
          rows,
        }
      },
    })

    function TeamView(props: { client: any; getSession: () => any }) {
      const [reg, regRefetch] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).registry({})
        } catch (e) {
          return { error: errText(e) }
        }
      })
      const [status, statusRefetch] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).status({})
        } catch (e) {
          return { projects: [], error: errText(e) }
        }
      })
      const [sessions, sessionsRefetch] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).sessions({})
        } catch (e) {
          return { sessions: [], error: errText(e) }
        }
      })
      // 模型列表只在首次展开下拉时拉取，之后复用缓存；刷新按钮不再触发 `opencode models`
      const [modelsWanted, setModelsWanted] = createSignal(false)
      const [models] = createResource(modelsWanted, async (wanted) => {
        if (!wanted) return { models: [] }
        try {
          return await props.client.rpc(TeamKit).models({})
        } catch (e) {
          return { models: [], error: String(e?.message ?? e) }
        }
      })
      const ensureModels = () => setModelsWanted(true)

      const [refreshing, setRefreshing] = createSignal(false)
      const [fetchedAt, setFetchedAt] = createSignal("")
      const [lastAction, setLastAction] = createSignal("")

      const refreshFast = async () => {
        if (refreshing()) return
        setRefreshing(true)
        try {
          await Promise.all([
            callRefetch(regRefetch),
            callRefetch(statusRefetch),
            callRefetch(sessionsRefetch),
            callRefetch(pillRefetch),
          ])
          setFetchedAt(new Date().toLocaleTimeString())
        } finally {
          setRefreshing(false)
        }
      }

      // 初次加载完成（或任意一次刷新完成）时更新时间戳
      createEffect(() => {
        if (!reg.loading && !status.loading && !sessions.loading) {
          setFetchedAt(new Date().toLocaleTimeString())
        }
      })

      // GUI 只触发命令，实际流程（模板生成/registry 登记/隔离验收）由当前会话的 agent 执行
      const [newPath, setNewPath] = createSignal("")
      const sendCommand = async (text: string) => {
        const session = props.getSession()
        if (!session) {
          setLastAction("⚠ 没有可用的当前会话")
          return
        }
        try {
          await session.server.client.session.prompt({ sessionID: session.id, text })
          setLastAction(`✓ 已发送：${text}`)
          setTimeout(() => void refreshFast(), 1500)
        } catch (e) {
          setLastAction(`✗ 发送失败：${e?.message ?? String(e)}`)
        }
      }
      const addProject = () => {
        const p = newPath().trim()
        if (!p) return
        void sendCommand(`/team/add-project ${p}`)
        setNewPath("")
      }
      // 浏览：调 main 进程原生目录选择框；失败（如 web 端）则静默禁用
      const browse = async () => {
        try {
          const p = await ctx.main(PickDir).pick()
          if (p) setNewPath(p)
        } catch {}
      }

      // —— 团队管理：列表 + 新建 + 切换（切换用原生 switchAgent API）——
      const [teamName, setTeamName] = createSignal("")
      const [teamProjects, setTeamProjects] = createSignal<string[]>([])
      const toggleTeamProject = (name: string) => {
        const cur = teamProjects()
        setTeamProjects(cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name])
      }
      const createTeam = () => {
        const n = teamName().trim()
        const ps = teamProjects()
        if (!n) {
          setLastAction("⚠ 请先填写团队名")
          return
        }
        if (ps.length === 0) {
          setLastAction("⚠ 请至少勾选一个项目")
          return
        }
        void sendCommand(`/team/new ${n} ${ps.join(" ")}`)
        setTeamName("")
        setTeamProjects([])
      }
      const switchTeam = async (name: string) => {
        const session = props.getSession()
        if (!session) return
        const agent = name === "default" ? "orchestrator" : `team/${name}`
        try {
          await session.server.client.session.switchAgent({ sessionID: session.id, agent })
          setLastAction(`✓ 已切换到 ${agent}`)
          setTimeout(() => void callRefetch(sessionsRefetch), 500)
        } catch (e) {
          setLastAction(`✗ 切换失败：${e?.message ?? String(e)}`)
        }
      }
      // 团队成员编辑：直接走 updateTeam RPC 改 registry，即改即生效
      const [editingTeam, setEditingTeam] = createSignal("")
      const [editSel, setEditSel] = createSignal<string[]>([])
      const startEditTeam = (name: string, members: string[]) => {
        setEditingTeam(name)
        setEditSel([...members])
      }
      const toggleEditMember = (pn: string) => {
        const cur = editSel()
        setEditSel(cur.includes(pn) ? cur.filter((x) => x !== pn) : [...cur, pn])
      }
      const saveTeam = async () => {
        const name = editingTeam()
        if (!name) return
        try {
          await props.client.rpc(TeamKit).updateTeam({ team: name, projects: editSel() })
          setLastAction(`✓ 团队 ${name} 成员已更新`)
          await Promise.all([callRefetch(regRefetch), callRefetch(pillRefetch)])
        } catch (e) {
          setLastAction(`✗ 保存失败：${e?.message ?? String(e)}`)
        }
        setEditingTeam("")
      }
      // 项目模型：下拉即改 registry（项目自己的 .opencode 配置若另有 model 仍然优先）
      const setProjectModel = async (name: string, model: string) => {
        try {
          await props.client.rpc(TeamKit).updateProject({ name, model })
          setLastAction(model ? `✓ ${name} 默认模型 → ${model}` : `✓ 已清除 ${name} 的默认模型`)
          await Promise.all([callRefetch(regRefetch), callRefetch(statusRefetch)])
        } catch (e) {
          setLastAction(`✗ 保存模型失败：${e?.message ?? String(e)}`)
        }
      }

      // 移除项目做二段确认，避免误点
      const [confirmRemove, setConfirmRemove] = createSignal("")
      let confirmTimer: any
      onCleanup(() => clearTimeout(confirmTimer))
      const removeProject = (name: string) => {
        if (confirmRemove() !== name) {
          setConfirmRemove(name)
          clearTimeout(confirmTimer)
          confirmTimer = setTimeout(() => setConfirmRemove(""), 3000)
          return
        }
        clearTimeout(confirmTimer)
        setConfirmRemove("")
        void sendCommand(`/team/remove-project ${name}`)
      }

      const projects = () => Object.entries(reg()?.projects ?? {})
      const teams = () => Object.entries(reg()?.teams ?? {})
      const recent = () => sessions()?.sessions ?? []
      const projectStatus = (name: string) => (status()?.projects ?? []).find((x: any) => x.name === name)

      const SectionTitle = (p: { title: string; count?: number; hint?: string }) => (
        <div style={{ display: "flex", "align-items": "baseline", gap: "6px", "margin-top": "2px" }}>
          <span style={{ "font-size": "11px", "font-weight": "600", color: UI.muted }}>{p.title}</span>
          <Show when={p.count !== undefined}>
            <span style={{ "font-size": "10px", color: UI.faint }}>{p.count}</span>
          </Show>
          <Show when={p.hint}>
            <span style={{ "font-size": "10px", color: UI.faint }}>· {p.hint}</span>
          </Show>
        </div>
      )

      return (
        <div
          style={{
            padding: "12px 12px 0",
            "font-size": "12px",
            "font-family": UI.font,
            color: UI.base,
            "background-color": "var(--v2-background-bg-base, transparent)",
            height: "100%",
            "box-sizing": "border-box",
            overflow: "auto",
            display: "flex",
            "flex-direction": "column",
          }}
        >
          <header style={{ display: "flex", "align-items": "center", gap: "8px", "padding-bottom": "10px" }}>
            <div style={{ display: "flex", "flex-direction": "column", gap: "2px", flex: "1", "min-width": "0" }}>
              <strong style={{ "font-size": "13px", "font-weight": "600", "letter-spacing": "0.01em" }}>Team</strong>
              <span style={{ "font-size": "10px", color: UI.faint }}>
                {refreshing() ? "正在同步…" : fetchedAt() ? `更新于 ${fetchedAt()}` : "多项目调度台"}
              </span>
            </div>
            <button
              type="button"
              style={{ ...btn, opacity: refreshing() ? "0.6" : "1", "min-width": "64px" }}
              disabled={refreshing()}
              aria-busy={refreshing()}
              onClick={() => void refreshFast()}
            >
              {refreshing() ? "刷新中…" : "刷新"}
            </button>
          </header>

          <div
            style={{
              flex: "1",
              "min-height": "0",
              "overflow-y": "auto",
              "overscroll-behavior": "contain",
              "scrollbar-width": "thin",
              "scrollbar-color": "var(--v2-border-border-strong, rgba(128,128,128,0.5)) transparent",
              display: "flex",
              "flex-direction": "column",
              gap: "12px",
              "padding-bottom": "12px",
            }}
          >

          <Show when={reg()?.error}>
            <div
              style={{
                border: `1px solid ${UI.danger}`,
                "border-radius": "8px",
                padding: "8px 10px",
                "font-size": "11px",
                color: UI.danger,
                background: "var(--v2-state-bg-danger, rgba(248,113,113,0.1))",
              }}
            >
              读取注册表失败：{String(reg()?.error)}
            </div>
          </Show>

          <Show when={lastAction()}>
            <div style={{ "font-size": "11px", color: UI.muted, "margin-top": "-4px" }}>{lastAction()}</div>
          </Show>

          <SectionTitle title="项目" count={projects().length} hint="接入、验收与默认模型" />
          <div style={{ display: "flex", gap: "6px" }}>
            <input
              type="text"
              value={newPath()}
              onInput={(e) => setNewPath(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addProject()
              }}
              placeholder="粘贴项目目录，如 D:/code/work/api"
              style={{
                flex: "1",
                "min-width": "0",
                background: UI.layer1,
                border: `1px solid ${UI.border}`,
                color: UI.base,
                "border-radius": "6px",
                padding: "5px 8px",
                "font-size": "11px",
                outline: "none",
              }}
            />
            <button type="button" style={btn} onClick={() => void browse()} title="打开系统目录选择框">
              浏览…
            </button>
            <button type="button" style={btnPrimary} onClick={addProject}>
              接入
            </button>
          </div>

          <Show
            when={!reg.loading && reg()}
            fallback={
              <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
                <For each={[0, 1]}>
                  {() => (
                    <div
                      style={{
                        height: "64px",
                        "border-radius": "10px",
                        border: `1px solid ${UI.borderMuted}`,
                        background: UI.layer1,
                        opacity: "0.5",
                      }}
                    />
                  )}
                </For>
                <span style={{ "font-size": "10px", color: UI.faint }}>正在读取注册表…</span>
              </div>
            }
          >
            <Show
              when={projects().length}
              fallback={
                <div
                  style={{
                    border: `1px dashed ${UI.border}`,
                    "border-radius": "10px",
                    padding: "16px 12px",
                    "text-align": "center",
                    color: UI.muted,
                    "font-size": "11px",
                  }}
                >
                  还没有项目。在上面粘贴目录，接入第一个。
                </div>
              }
            >
              <div style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
                <For each={projects()}>
                  {([name, p]: any) => {
                    const st = () => projectStatus(name)
                    const effective = () => st()?.effectiveModel ?? null
                    const modelValue = () => st()?.projectModel ?? st()?.model ?? ""
                    const source = () =>
                      st()?.projectModel ? "项目配置优先" : st()?.model ? "来自注册表" : "未配置"
                    const enabledMcp = () => (st()?.mcp ?? []).filter((m: any) => !m.disabled)
                    const disabledMcp = () => (st()?.mcp ?? []).filter((m: any) => m.disabled)
                    const caps = () => p.capabilities ?? []
                    return (
                      <article
                        style={{
                          border: `1px solid ${UI.border}`,
                          "border-radius": "10px",
                          padding: "10px",
                          background: UI.layer1,
                          display: "flex",
                          "flex-direction": "column",
                          gap: "6px",
                        }}
                      >
                        <div style={{ display: "flex", "align-items": "center", gap: "6px", "min-width": "0" }}>
                          <span
                            title={effective() ? `生效模型：${effective()}` : "未配置模型，派发会报错"}
                            style={{
                              width: "6px",
                              height: "6px",
                              "border-radius": "50%",
                              "flex-shrink": "0",
                              background: effective() ? UI.success : UI.warning,
                            }}
                          />
                          <strong
                            style={{
                              "font-size": "12px",
                              "font-weight": "600",
                              overflow: "hidden",
                              "text-overflow": "ellipsis",
                              "white-space": "nowrap",
                            }}
                          >
                            {name}
                          </strong>
                          <Show when={!effective()}>
                            <span
                              style={{
                                "font-size": "9px",
                                color: UI.warning,
                                border: `1px solid ${UI.warning}`,
                                "border-radius": "999px",
                                padding: "0 6px",
                                "line-height": "15px",
                              }}
                            >
                              未配模型
                            </span>
                          </Show>
                          <span style={{ flex: "1" }} />
                          <button
                            type="button"
                            style={btnSubtle}
                            title="跑验收 checklist（隔离探测 + MCP 健康检查）"
                            onClick={() => void sendCommand(`/team/verify ${name}`)}
                          >
                            验收
                          </button>
                          <button
                            type="button"
                            style={confirmRemove() === name ? btnDanger : { ...btnDanger, opacity: "0.7" }}
                            title={confirmRemove() === name ? "再点一次确认移除" : "从团队移除（目录保留）"}
                            onClick={() => removeProject(name)}
                          >
                            {confirmRemove() === name ? "确认移除" : "移除"}
                          </button>
                        </div>

                        <div
                          style={{
                            display: "flex",
                            gap: "8px",
                            "align-items": "center",
                            "font-size": "10px",
                            color: UI.faint,
                            "min-width": "0",
                          }}
                        >
                          <span
                            title={p.directory}
                            style={{
                              overflow: "hidden",
                              "text-overflow": "ellipsis",
                              "white-space": "nowrap",
                              flex: "1",
                              "font-family": "var(--v2-font-family-mono, monospace)",
                            }}
                          >
                            {p.directory}
                          </span>
                          <span style={{ "flex-shrink": "0" }}>{source()}</span>
                        </div>

                        <Show when={p.description}>
                          <div style={{ "font-size": "11px", color: UI.muted, "line-height": "1.5" }}>
                            {p.description}
                          </div>
                        </Show>

                        <div style={{ display: "flex", gap: "6px", "align-items": "center", "min-width": "0" }}>
                          <select
                            value={modelValue()}
                            onFocus={ensureModels}
                            onMouseDown={ensureModels}
                            onChange={(e) => void setProjectModel(name, e.currentTarget.value)}
                            style={{
                              "min-width": "0",
                              "max-width": "260px",
                              flex: "1",
                              background: UI.layer2,
                              color: UI.base,
                              border: `1px solid ${UI.border}`,
                              "border-radius": "6px",
                              padding: "3px 6px",
                              "font-size": "11px",
                            }}
                            title="默认模型（项目 .opencode 显式配置优先）"
                          >
                            <option value="" style={{ background: "var(--v2-background-bg-layer-02, #2b2b2b)" }}>
                              （未配置）
                            </option>
                            <For
                              each={(() => {
                                const list: string[] = models()?.models ?? []
                                const cur = modelValue()
                                return cur && !list.includes(cur) ? [cur, ...list] : list
                              })()}
                            >
                              {(m) => (
                                <option
                                  value={m}
                                  style={{
                                    background: "var(--v2-background-bg-layer-02, #2b2b2b)",
                                    color: UI.base,
                                  }}
                                >
                                  {m}
                                </option>
                              )}
                            </For>
                          </select>
                          <Show when={models.loading}>
                            <span style={{ "font-size": "10px", color: UI.faint }}>模型加载中…</span>
                          </Show>
                        </div>

                        <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px", "align-items": "center" }}>
                          <For each={caps().slice(0, 3)}>
                            {(c) => (
                              <span
                                style={{
                                  "font-size": "10px",
                                  "border-radius": "999px",
                                  padding: "0 7px",
                                  "line-height": "16px",
                                  background: UI.layer2,
                                  color: UI.muted,
                                  border: `1px solid ${UI.borderMuted}`,
                                }}
                              >
                                {c}
                              </span>
                            )}
                          </For>
                          <Show when={caps().length > 3}>
                            <span style={{ "font-size": "10px", color: UI.faint }}>+{caps().length - 3}</span>
                          </Show>
                          <Show when={enabledMcp().length}>
                            <For each={enabledMcp()}>
                              {(m: any) => (
                                <span
                                  title={`MCP 已启用：${m.name}`}
                                  style={{
                                    "font-size": "10px",
                                    "border-radius": "999px",
                                    padding: "0 7px",
                                    "line-height": "16px",
                                    color: UI.success,
                                    border: `1px solid ${UI.success}`,
                                  }}
                                >
                                  ✓ {m.name}
                                </span>
                              )}
                            </For>
                          </Show>
                          <Show when={disabledMcp().length}>
                            <span
                              title={disabledMcp().map((m: any) => m.name).join(", ")}
                              style={{ "font-size": "10px", color: UI.faint }}
                            >
                              {disabledMcp().length} 个 MCP 已禁用
                            </span>
                          </Show>
                          <Show when={!st()}>
                            <span style={{ "font-size": "10px", color: UI.faint }}>状态读取中…</span>
                          </Show>
                        </div>

                        <Show when={(st()?.skills ?? []).length}>
                          <div style={{ "font-size": "10px", color: UI.faint }}>
                            skills · {(st()?.skills ?? []).join(", ")}
                          </div>
                        </Show>
                      </article>
                    )
                  }}
                </For>
              </div>
            </Show>
          </Show>

          <SectionTitle title="团队" count={teams().length} hint="切换团队头或编辑成员" />
          <Show
            when={teams().length}
            fallback={
              <div style={{ "font-size": "11px", color: UI.faint, padding: "6px 0" }}>
                还没有团队。用下面的表单把项目编成一组。
              </div>
            }
          >
            <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
              <For each={teams()}>
                {([tname, t]: any) => (
                  <div
                    style={{
                      border: `1px solid ${UI.border}`,
                      "border-radius": "10px",
                      padding: "8px 10px",
                      background: UI.layer1,
                      display: "flex",
                      "flex-direction": "column",
                      gap: "4px",
                    }}
                  >
                    <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                      <strong style={{ "font-size": "12px" }}>{tname}</strong>
                      <span style={{ "font-size": "10px", color: UI.faint }}>
                        {(t.projects ?? []).length} 个项目
                      </span>
                      <span style={{ flex: "1" }} />
                      <button type="button" style={btnSubtle} onClick={() => startEditTeam(tname, t.projects ?? [])}>
                        编辑
                      </button>
                      <button
                        type="button"
                        style={{ ...btn, color: UI.accent, "border-color": UI.accent }}
                        onClick={() => void switchTeam(tname)}
                      >
                        切换
                      </button>
                    </div>
                    <div style={{ "font-size": "10px", color: UI.muted, "line-height": "1.5" }}>
                      {(t.projects ?? []).join(" · ") || "（无成员）"}
                    </div>
                    <Show when={editingTeam() === tname}>
                      <div
                        style={{
                          display: "grid",
                          "grid-template-columns": "repeat(auto-fill, minmax(110px, 1fr))",
                          gap: "4px 8px",
                          padding: "6px 0 2px",
                          "border-top": `1px dashed ${UI.borderMuted}`,
                          "margin-top": "2px",
                        }}
                      >
                        <For each={Object.keys(reg()?.projects ?? {})}>
                          {(pn) => (
                            <label
                              style={{
                                display: "flex",
                                gap: "5px",
                                "align-items": "center",
                                cursor: "pointer",
                                "font-size": "11px",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={editSel().includes(pn)}
                                onChange={() => toggleEditMember(pn)}
                                style={{ "accent-color": "var(--v2-background-bg-accent, #38bdf8)" }}
                              />
                              {pn}
                            </label>
                          )}
                        </For>
                      </div>
                      <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end" }}>
                        <button type="button" style={btnSubtle} onClick={() => setEditingTeam("")}>
                          取消
                        </button>
                        <button type="button" style={btnPrimary} onClick={() => void saveTeam()}>
                          保存
                        </button>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>

          <div
            style={{
              border: `1px dashed ${UI.border}`,
              "border-radius": "10px",
              padding: "8px 10px",
              display: "flex",
              "flex-direction": "column",
              gap: "6px",
            }}
          >
            <div style={{ display: "flex", gap: "6px", "align-items": "center" }}>
              <input
                type="text"
                value={teamName()}
                onInput={(e) => setTeamName(e.currentTarget.value)}
                placeholder="新团队名"
                style={{
                  width: "130px",
                  background: UI.layer1,
                  border: `1px solid ${UI.border}`,
                  color: UI.base,
                  "border-radius": "6px",
                  padding: "4px 8px",
                  "font-size": "11px",
                  outline: "none",
                }}
              />
              <span style={{ flex: "1" }} />
              <button type="button" style={btnPrimary} onClick={createTeam}>
                新建团队
              </button>
            </div>
            <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px" }}>
              <For each={Object.keys(reg()?.projects ?? {})}>
                {(pn) => (
                  <button
                    type="button"
                    onClick={() => toggleTeamProject(pn)}
                    style={{
                      cursor: "pointer",
                      "font-size": "10px",
                      "border-radius": "999px",
                      padding: "1px 8px",
                      "line-height": "16px",
                      color: teamProjects().includes(pn) ? UI.accent : UI.muted,
                      background: teamProjects().includes(pn) ? UI.accentBg : "transparent",
                      border: `1px solid ${teamProjects().includes(pn) ? UI.accent : UI.borderMuted}`,
                    }}
                  >
                    {teamProjects().includes(pn) ? "✓ " : ""}
                    {pn}
                  </button>
                )}
              </For>
            </div>
          </div>

          <SectionTitle title="最近会话" count={recent().length} hint="派发与团队会话" />
          <Show
            when={!sessions.loading && recent().length}
            fallback={
              <div style={{ "font-size": "11px", color: UI.faint, padding: "4px 0" }}>
                {sessions.loading ? "正在读取会话…" : "暂无会话记录。"}
              </div>
            }
          >
            <div style={{ display: "flex", "flex-direction": "column" }}>
              <For each={recent()}>
                {(s: any) => (
                  <div
                    style={{
                      display: "flex",
                      "align-items": "center",
                      gap: "6px",
                      padding: "5px 0",
                      "border-bottom": `1px dashed ${UI.borderMuted}`,
                      "min-width": "0",
                    }}
                  >
                    <span
                      title={s.outcome}
                      style={{
                        width: "6px",
                        height: "6px",
                        "border-radius": "50%",
                        "flex-shrink": "0",
                        background:
                          s.outcome === "succeeded"
                            ? UI.success
                            : s.outcome === "failed"
                              ? UI.danger
                              : UI.warning,
                      }}
                    />
                    <span
                      style={{
                        flex: "1",
                        "min-width": "0",
                        overflow: "hidden",
                        "text-overflow": "ellipsis",
                        "white-space": "nowrap",
                        "font-size": "11px",
                      }}
                      title={s.title}
                    >
                      {s.title}
                    </span>
                    <span
                      style={{
                        "font-size": "10px",
                        color: UI.faint,
                        "flex-shrink": "0",
                        "max-width": "120px",
                        overflow: "hidden",
                        "text-overflow": "ellipsis",
                        "white-space": "nowrap",
                      }}
                      title={s.directory}
                    >
                      {dirName(s.directory)}
                    </span>
                    <span style={{ "font-size": "10px", color: UI.faint, "flex-shrink": "0" }}>
                      {timeAgo(s.updated)}
                    </span>
                  </div>
                )}
              </For>
            </div>
          </Show>
          </div>
        </div>
      )
    }

    // ——————————————————————————————————————————————————————————————
    // 记忆面板：后端直读记忆库（不进展会上下文），只「初载 + 手动刷新」。
    // 全面板唯一写操作 = 拍板「同意入库」。
    // ——————————————————————————————————————————————————————————————
    function MemoryView(props: { client: any }) {
      const load = async () => {
        try {
          const r = await props.client.rpc(TeamKit).memoryOverview({})
          setFetchedAt(new Date().toLocaleTimeString())
          return r
        } catch (e) {
          return { configured: true, exists: true, error: errText(e) }
        }
      }
      const [refreshing, setRefreshing] = createSignal(false)
      const [fetchedAt, setFetchedAt] = createSignal("")
      const [data, { refetch }] = createResource(load)
      const [detail, setDetail] = createSignal<any>(null)
      const [backTo, setBackTo] = createSignal<any>(null)
      const [busy, setBusy] = createSignal("")
      const [notice, setNotice] = createSignal<any>(null)
      const [approved, setApproved] = createSignal<string[]>([])
      const [deferred, setDeferred] = createSignal<string[]>([])
      const [query, setQuery] = createSignal("")
      const [searching, setSearching] = createSignal(false)
      const [results, setResults] = createSignal<any>(null)

      // 唯一会重新读库的入口：手动刷新按钮（打开页签时的初载由 createResource 完成）
      const refresh = async () => {
        if (refreshing()) return
        setRefreshing(true)
        try {
          setNotice(null)
          setApproved([])
          setDeferred([])
          setResults(null)
          await refetch()
        } finally {
          setRefreshing(false)
        }
      }

      const showCard = async (path: string, fallbackTitle?: string) => {
        setDetail({ title: fallbackTitle || "读取中…", text: "", meta: null, loading: true, path })
        try {
          const r = await props.client.rpc(TeamKit).memoryCard({ path })
          if (r?.ok) {
            setDetail({ title: r.title || fallbackTitle || path, text: r.body || "", meta: r.meta || null, loading: false, path })
          } else {
            setDetail({ title: fallbackTitle || "读取失败", text: r?.error || "读取失败", meta: null, loading: false, path })
          }
        } catch (e) {
          setDetail({ title: fallbackTitle || "读取失败", text: errText(e), meta: null, loading: false, path })
        }
      }

      // 列表/卡片打开：全新导航，清掉「返回」栈
      const openCard = (path: string, fallbackTitle?: string) => {
        setBackTo(null)
        return showCard(path, fallbackTitle)
      }

      // 详情里的「查看全文」：记住当前卡片，全文文件在同一个抽屉里打开
      const openFull = async (rel: string) => {
        const cur = detail()
        setBackTo(cur?.path ? { path: cur.path, title: cur.title } : null)
        await showCard(rel)
        setDetail((d: any) => (d && d.path === rel ? { ...d, title: `全文 · ${rel}` } : d))
      }

      const goBack = () => {
        const b = backTo()
        setBackTo(null)
        if (b) void showCard(b.path, b.title)
      }

      const approve = async (name: string) => {
        if (busy()) return
        setBusy(name)
        setNotice(null)
        try {
          const r = await props.client.rpc(TeamKit).memoryApprove({ name })
          if (r?.ok) {
            setApproved([...approved(), name])
            setNotice({ kind: "ok", text: `✓ 已入库：${r.to || name} · commit ${r.commit || "(未取到 hash)"}` })
          } else {
            setNotice({ kind: "error", text: `✗ 入库失败：${r?.error || "未知错误"}` })
          }
        } catch (e) {
          setNotice({ kind: "error", text: `✗ 入库失败：${errText(e)}` })
        } finally {
          setBusy("")
        }
      }

      const defer = (name: string) => {
        if (!deferred().includes(name)) setDeferred([...deferred(), name])
      }

      const runSearch = async () => {
        const q = query().trim()
        if (!q || searching()) return
        setSearching(true)
        try {
          const r = await props.client.rpc(TeamKit).memorySearch({ query: q, limit: 5 })
          setResults(r)
        } catch (e) {
          setResults({ hits: [], error: errText(e) })
        } finally {
          setSearching(false)
        }
      }

      const openInstall = async () => {
        try {
          const hub = String(d()?.hub || "").replace(/[\\/]+$/, "")
          if (!hub) return
          await ctx.main(OpenPath).open(`${hub}/INSTALL.md`)
        } catch {}
      }

      const d = () => data() ?? ({} as any)
      const rows = () => d().todayRows ?? []
      const counts = () => d().todayCounts ?? { total: 0, succeeded: 0, failed: 0, suspect: 0 }
      const projectList = () => d().projects ?? []
      const draftList = () => (d().drafts ?? []).filter((x: any) => !approved().includes(x.name))
      const suspectList = () => d().suspect ?? []

      const stateText = (s: string) =>
        s === "succeeded"
          ? "成"
          : s === "failed"
            ? "败"
            : s === "partial"
              ? "部分"
              : s === "timeout"
                ? "超时"
                : s === "unverified"
                  ? "存疑"
                  : s || "?"
      const stateColor = (s: string) =>
        s === "succeeded" ? UI.success : s === "failed" ? UI.danger : UI.warning

      const SectionTitle = (p: { title: string; count?: number | string; hint?: string }) => (
        <div style={{ display: "flex", "align-items": "baseline", gap: "6px", "margin-top": "2px" }}>
          <span style={{ "font-size": "11px", "font-weight": "600", color: UI.muted }}>{p.title}</span>
          <Show when={p.count !== undefined}>
            <span style={{ "font-size": "10px", color: UI.faint }}>{p.count}</span>
          </Show>
          <Show when={p.hint}>
            <span style={{ "font-size": "10px", color: UI.faint }}>· {p.hint}</span>
          </Show>
        </div>
      )

      const Empty = (p: { text: string }) => (
        <div
          style={{
            border: `1px dashed ${UI.borderMuted}`,
            "border-radius": "8px",
            padding: "10px",
            "font-size": "11px",
            color: UI.faint,
            "text-align": "center",
            "line-height": "1.6",
          }}
        >
          {p.text}
        </div>
      )

      const LinkRow = (p: { title: string; meta: string; excerpt?: string; path: string }) => (
        <button
          type="button"
          onClick={() => void openCard(p.path, p.title)}
          title={p.path}
          style={{
            display: "flex",
            "flex-direction": "column",
            gap: "2px",
            "align-items": "stretch",
            "text-align": "left",
            cursor: "pointer",
            border: `1px solid ${UI.borderMuted}`,
            "border-radius": "8px",
            background: "transparent",
            color: UI.base,
            padding: "6px 8px",
            "font-size": "11px",
          }}
        >
          <span style={{ "font-weight": "600", "line-height": "1.4" }}>{p.title}</span>
          <span style={{ "font-size": "10px", color: UI.faint }}>{p.meta}</span>
          <Show when={p.excerpt}>
            <span style={{ "font-size": "10px", color: UI.muted, "line-height": "1.5" }}>{p.excerpt}</span>
          </Show>
        </button>
      )

      return (
        <div
          style={{
            position: "relative",
            padding: "12px 12px 0",
            "font-size": "12px",
            "font-family": UI.font,
            color: UI.base,
            "background-color": "var(--v2-background-bg-base, transparent)",
            height: "100%",
            "box-sizing": "border-box",
            overflow: "hidden",
            display: "flex",
            "flex-direction": "column",
          }}
        >
          <header style={{ display: "flex", "align-items": "center", gap: "8px", "padding-bottom": "10px" }}>
            <div style={{ display: "flex", "flex-direction": "column", gap: "2px", flex: "1", "min-width": "0" }}>
              <strong style={{ "font-size": "13px", "font-weight": "600", "letter-spacing": "0.01em" }}>记忆</strong>
              <span
                style={{ "font-size": "10px", color: UI.faint, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}
                title={d().dir || ""}
              >
                {refreshing() ? "正在读账本…" : fetchedAt() ? `更新于 ${fetchedAt()}` : "团队记忆账本"}
              </span>
            </div>
            <button
              type="button"
              data-testid="memory-refresh"
              style={{ ...btn, opacity: refreshing() ? "0.6" : "1", "min-width": "64px" }}
              disabled={refreshing()}
              aria-busy={refreshing()}
              onClick={() => void refresh()}
            >
              {refreshing() ? "刷新中…" : "刷新"}
            </button>
          </header>

          <div
            style={{
              flex: "1",
              "min-height": "0",
              "overflow-y": "auto",
              "overscroll-behavior": "contain",
              "scrollbar-width": "thin",
              "scrollbar-color": "var(--v2-border-border-strong, rgba(128,128,128,0.5)) transparent",
              display: "flex",
              "flex-direction": "column",
              gap: "10px",
              "padding-bottom": "14px",
            }}
          >
            <Show when={d().error}>
              <div
                style={{
                  border: `1px solid ${UI.danger}`,
                  "border-radius": "8px",
                  padding: "8px 10px",
                  "font-size": "11px",
                  color: UI.danger,
                  background: "var(--v2-state-bg-danger, rgba(248,113,113,0.1))",
                }}
              >
                读取记忆库失败：{String(d().error)}
              </div>
            </Show>

            {/* 首屏加载：只读一次，不等自动轮询 */}
            <Show when={!data() && data.loading}>
              <div style={{ "font-size": "11px", color: UI.faint }}>正在读取账本…</div>
            </Show>

            {/* 库不存在：引导，不白屏 */}
            <Show when={data() && (!d().configured || d().exists === false)}>
              <div
                style={{
                  border: `1px solid ${UI.border}`,
                  "border-radius": "10px",
                  padding: "14px 12px",
                  background: UI.layer1,
                  display: "flex",
                  "flex-direction": "column",
                  gap: "8px",
                }}
              >
                <strong style={{ "font-size": "12px" }}>记忆库还没就绪</strong>
                <div style={{ "font-size": "11px", color: UI.muted, "line-height": "1.7" }}>
                  这个页签读的是 hub 配置里 <code>options.memory.dir</code> 指向的本地 Markdown 记忆库。
                  <Show when={d().configured === false}>
                    <span> 当前没有配置记忆库。</span>
                  </Show>
                  <Show when={d().configured && d().exists === false}>
                    <span> 当前路径不存在：{d().dir}</span>
                  </Show>
                </div>
                <div style={{ "font-size": "11px", color: UI.muted }}>在 hub 目录先初始化：</div>
                <pre
                  style={{
                    margin: "0",
                    padding: "8px 10px",
                    "border-radius": "6px",
                    background: UI.layer2,
                    "font-family": "var(--v2-font-family-mono, monospace)",
                    "font-size": "11px",
                    "white-space": "pre-wrap",
                  }}
                >
                  node bin/team-init-memory.mjs
                </pre>
                <div style={{ "font-size": "11px", color: UI.muted, "line-height": "1.7" }}>
                  再到 <code>.opencode/opencode.json</code> 的 <code>options.memory.dir</code> 填路径；步骤见 INSTALL.md 的「初始化团队记忆库」一节。
                </div>
                <div>
                  <button type="button" style={btnPrimary} onClick={() => void openInstall()}>
                    打开 INSTALL.md
                  </button>
                </div>
              </div>
            </Show>

            <Show when={data() && d().configured && d().exists !== false}>
              <Show when={d().empty}>
                <div
                  style={{
                    border: `1px dashed ${UI.border}`,
                    "border-radius": "8px",
                    padding: "10px",
                    "font-size": "11px",
                    color: UI.muted,
                    "text-align": "center",
                  }}
                >
                  账本是空的：派一单试试，或等 23:00 史官写出第一份流水。
                </div>
              </Show>

              {/* ① 今日流水 */}
              <SectionTitle
                title="今日流水"
                count={counts().total}
                hint={`${d().today || ""} · 来自 ${d().todayFrom === "digest" ? "digest" : "events 卡片"}`}
              />
              <div style={{ display: "flex", gap: "8px", "font-size": "10px", color: UI.muted }}>
                <span>
                  今日 <strong style={{ color: UI.base }}>{counts().total}</strong> 单
                </span>
                <span style={{ color: UI.success }}>成 {counts().succeeded}</span>
                <span style={{ color: counts().failed ? UI.danger : UI.faint }}>败 {counts().failed}</span>
                <span style={{ color: counts().suspect ? UI.warning : UI.faint }}>存疑 {counts().suspect}</span>
              </div>
              <Show when={rows().length} fallback={<Empty text="今天还没有落账。派一单，或等 23:00 史官写今日流水。" />}>
                <div style={{ display: "flex", "flex-direction": "column" }}>
                  <For each={rows()}>
                    {(r: any) => (
                      <div
                        style={{
                          display: "flex",
                          "align-items": "baseline",
                          gap: "6px",
                          padding: "4px 0",
                          "border-bottom": `1px dashed ${UI.borderMuted}`,
                          "min-width": "0",
                        }}
                      >
                        <span
                          style={{
                            "font-family": "var(--v2-font-family-mono, monospace)",
                            "font-size": "10px",
                            color: UI.faint,
                            "flex-shrink": "0",
                            width: "36px",
                          }}
                        >
                          {r.time}
                        </span>
                        <span
                          style={{
                            "font-size": "10px",
                            color: UI.muted,
                            "flex-shrink": "0",
                            "max-width": "84px",
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                          }}
                          title={r.project}
                        >
                          {r.project}
                        </span>
                        <span
                          style={{
                            flex: "1",
                            "min-width": "0",
                            "font-size": "11px",
                            overflow: "hidden",
                            "text-overflow": "ellipsis",
                            "white-space": "nowrap",
                          }}
                          title={r.text}
                        >
                          {r.text}
                        </span>
                        <span
                          style={{
                            "font-size": "10px",
                            color: stateColor(r.state),
                            "flex-shrink": "0",
                            border: `1px solid ${stateColor(r.state)}`,
                            "border-radius": "999px",
                            padding: "0 6px",
                            "line-height": "15px",
                          }}
                        >
                          {stateText(r.state)}
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>

              {/* ② 项目卡片 */}
              <SectionTitle title="项目活页" count={projectList().length} hint="open 遗留 · 坑与注意 · 最近事件" />
              <Show when={projectList().length} fallback={<Empty text="还没有项目活页。史官归纳第一份后会出现在这里。" />}>
                <div style={{ display: "flex", "flex-direction": "column", gap: "6px" }}>
                  <For each={projectList()}>
                    {(p: any) => (
                      <article
                        style={{
                          border: `1px solid ${UI.border}`,
                          "border-radius": "10px",
                          padding: "8px 10px",
                          background: UI.layer1,
                          display: "flex",
                          "flex-direction": "column",
                          gap: "4px",
                        }}
                      >
                        <div style={{ display: "flex", "align-items": "center", gap: "6px", "min-width": "0" }}>
                          <span
                            title={p.status || ""}
                            style={{
                              width: "6px",
                              height: "6px",
                              "border-radius": "50%",
                              "flex-shrink": "0",
                              background: p.open > 0 ? UI.warning : UI.success,
                            }}
                          />
                          <strong style={{ "font-size": "12px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}>
                            {p.name}
                          </strong>
                          <span style={{ flex: "1" }} />
                          <button type="button" style={btnSubtle} onClick={() => void openCard(p.path, `${p.name} · 活页`)}>
                            看全文
                          </button>
                        </div>
                        <div style={{ display: "flex", gap: "8px", "font-size": "10px", color: UI.muted }}>
                          <span style={{ color: p.open ? UI.warning : UI.faint }}>open {p.open}</span>
                          <span style={{ color: UI.faint }}>坑 {p.pits}</span>
                          <span title={p.lastHit ? `最近被带过：${p.lastHit}` : "还没有被派单召回带过"} style={{ color: p.hits ? UI.base : UI.faint }}>
                            被带过 {p.hits ?? 0} 次
                          </span>
                          <span style={{ color: UI.faint }}>最近 {p.lastEvent || p.updated || "—"}</span>
                        </div>
                        <Show when={p.goal}>
                          <div style={{ "font-size": "10px", color: UI.muted, "line-height": "1.5" }}>{p.goal}</div>
                        </Show>
                      </article>
                    )}
                  </For>
                </div>
              </Show>

              {/* ③ 拍板待办（唯一写操作） */}
              <SectionTitle title="拍板待办" count={draftList().length} hint="同意即移入 decisions/ 并 commit" />
              <Show
                when={draftList().length}
                fallback={<Empty text="没有待拍板的。史官出草稿后会出现在这里。" />}
              >
                <div style={{ display: "flex", "flex-direction": "column", gap: "8px" }}>
                  <For each={draftList()}>
                    {(x: any) => (
                      <article
                        style={{
                          border: `1px solid ${UI.border}`,
                          "border-radius": "10px",
                          padding: "9px 10px",
                          background: UI.layer1,
                          display: "flex",
                          "flex-direction": "column",
                          gap: "5px",
                        }}
                      >
                        <strong style={{ "font-size": "12px", "line-height": "1.4" }}>{x.title}</strong>
                        <div style={{ "font-size": "10px", color: UI.faint }}>
                          {[x.date, x.project, x.status].filter(Boolean).join(" · ")}
                        </div>
                        <For each={x.points}>
                          {(point: string) => (
                            <div style={{ "font-size": "10px", color: UI.muted, "line-height": "1.55", "padding-left": "8px" }}>
                              · {point}
                            </div>
                          )}
                        </For>
                        <div style={{ display: "flex", gap: "6px", "justify-content": "flex-end", "padding-top": "2px" }}>
                          <Show
                            when={!deferred().includes(x.name)}
                            fallback={<span style={{ "font-size": "10px", color: UI.faint }}>已放着（刷新可恢复）</span>}
                          >
                            <button type="button" style={btnSubtle} data-testid={`memory-defer-${x.name}`} onClick={() => defer(x.name)}>
                              先放着
                            </button>
                            <button
                              type="button"
                              data-testid={`memory-approve-${x.name}`}
                              style={{ ...btnPrimary, opacity: busy() === x.name ? "0.6" : "1" }}
                              disabled={busy() === x.name}
                              onClick={() => void approve(x.name)}
                            >
                              {busy() === x.name ? "入库中…" : "同意入库"}
                            </button>
                          </Show>
                        </div>
                      </article>
                    )}
                  </For>
                </div>
              </Show>
              <Show when={notice()}>
                <div
                  style={{
                    "font-size": "11px",
                    color: notice()?.kind === "ok" ? UI.success : UI.danger,
                    "line-height": "1.5",
                    "word-break": "break-all",
                  }}
                >
                  {notice()?.text}
                </div>
              </Show>

              {/* ④ 搜索 */}
              <SectionTitle title="搜索" hint="扫 events / projects / digest，top 5" />
              <div style={{ display: "flex", gap: "6px" }}>
                <input
                  type="text"
                  data-testid="memory-search-input"
                  value={query()}
                  onInput={(e) => setQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runSearch()
                  }}
                  placeholder="关键词，回车搜索"
                  style={{
                    flex: "1",
                    "min-width": "0",
                    background: UI.layer1,
                    border: `1px solid ${UI.border}`,
                    color: UI.base,
                    "border-radius": "6px",
                    padding: "5px 8px",
                    "font-size": "11px",
                    outline: "none",
                  }}
                />
                <button type="button" style={btnPrimary} data-testid="memory-search-run" disabled={searching()} onClick={() => void runSearch()}>
                  {searching() ? "搜索中…" : "搜索"}
                </button>
              </div>
              <Show when={results()}>
                <Show when={results()?.error}>
                  <div style={{ "font-size": "11px", color: UI.danger }}>搜索失败：{results()?.error}</div>
                </Show>
                <Show
                  when={(results()?.hits ?? []).length}
                  fallback={<div style={{ "font-size": "11px", color: UI.faint }}>没有命中。换个关键词，或去掉项目限定。</div>}
                >
                  <div style={{ display: "flex", "flex-direction": "column", gap: "5px" }}>
                    <div style={{ "font-size": "10px", color: UI.faint }}>
                      扫描 {results()?.scanned ?? 0} 个文件，命中 {results()?.total ?? 0} 条
                    </div>
                    <For each={results()?.hits ?? []}>
                      {(h: any) => (
                        <LinkRow
                          title={h.title || h.path}
                          meta={[h.project, h.date, h.state, h.hits ? `被带过 ${h.hits} 次` : "", `分数 ${h.score}`].filter(Boolean).join(" · ")}
                          excerpt={(h.excerpt ?? [])[0] || ""}
                          path={h.path}
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </Show>

              {/* ⑤ 存疑区 */}
              <SectionTitle
                title="存疑区"
                count={d().suspectTotal ?? suspectList().length}
                hint="state=unverified 或 dispatch 未核验（不含 import）"
              />
              <Show when={suspectList().length} fallback={<Empty text="没有存疑卡，全部有据可查。" />}>
                <div style={{ display: "flex", "flex-direction": "column", gap: "5px" }}>
                  <For each={suspectList()}>
                    {(s: any) => (
                      <LinkRow
                        title={s.title}
                        meta={[s.project, s.date, s.state, s.reason].filter(Boolean).join(" · ")}
                        excerpt={s.excerpt}
                        path={s.path}
                      />
                    )}
                  </For>
                  <Show when={(d().suspectTotal ?? 0) > suspectList().length}>
                    <div style={{ "font-size": "10px", color: UI.faint }}>
                      只展示最近 {suspectList().length} 条，共 {d().suspectTotal} 条；更多用上面的搜索。
                    </div>
                  </Show>
                </div>
              </Show>
            </Show>
          </div>

          {/* 卡片全文抽屉：覆盖整个面板，点关闭返回列表 */}
          <Show when={detail()}>
            <div
              style={{
                position: "absolute",
                inset: "0",
                "z-index": "20",
                background: "var(--v2-background-bg-base, #1c1c1c)",
                display: "flex",
                "flex-direction": "column",
              }}
            >
              <header
                style={{
                  display: "flex",
                  "align-items": "center",
                  gap: "8px",
                  padding: "12px",
                  "border-bottom": `1px solid ${UI.borderMuted}`,
                }}
              >
                <div style={{ flex: "1", "min-width": "0", display: "flex", "flex-direction": "column", gap: "2px" }}>
                  <strong
                    style={{ "font-size": "12px", overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}
                    title={detail().title}
                  >
                    {detail().title}
                  </strong>
                  <span
                    style={{ "font-size": "10px", color: UI.faint, overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}
                    title={detail()?.path || ""}
                  >
                    {detail()?.meta
                      ? [detail().meta.project, detail().meta.date, detail().meta.state, detail().meta.verified === "false" ? "未核验" : ""]
                          .filter(Boolean)
                          .join(" · ")
                      : detail()?.path || ""}
                  </span>
                </div>
                <Show when={backTo()}>
                  <button type="button" style={btn} onClick={goBack}>
                    返回
                  </button>
                </Show>
                <button
                  type="button"
                  style={btn}
                  onClick={() => {
                    setDetail(null)
                    setBackTo(null)
                  }}
                >
                  关闭
                </button>
              </header>
              <div
                style={{
                  flex: "1",
                  "min-height": "0",
                  "overflow-y": "auto",
                  padding: "4px 12px 16px",
                  "font-size": "12px",
                  "line-height": "1.65",
                }}
              >
                <Show when={!detail()?.loading} fallback={<div style={{ "font-size": "11px", color: UI.faint }}>正在读取…</div>}>
                  <ctx.ui.Markdown text={stripFullTextLine(detail()?.text)} />
                  <Show when={fullTextRef(detail()?.text)}>
                    {(rel) => (
                      <div style={{ "margin-top": "10px" }}>
                        <button
                          type="button"
                          style={{ ...btnSubtle, color: UI.accent, padding: "0", border: "none" }}
                          title={`打开 ${rel()}`}
                          onClick={() => void openFull(rel())}
                        >
                          查看全文 → {rel()}
                        </button>
                      </div>
                    )}
                  </Show>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      )
    }
  },
  // Electron main 进程：原生目录选择框
  main(ctx) {
    ctx.provide(PickDir, {
      pick: async () => {
        const result = await dialog.showOpenDialog({ properties: ["openDirectory"] })
        return result.canceled || result.filePaths.length === 0 ? "" : result.filePaths[0]
      },
    })
    ctx.provide(OpenPath, {
      open: async (path) => {
        try {
          const err = await shell.openPath(String(path || ""))
          return !err
        } catch {
          return false
        }
      },
    })
  },
})
