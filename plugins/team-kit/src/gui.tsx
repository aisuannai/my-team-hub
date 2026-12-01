import { For, Show, createEffect, createResource, createSignal, onCleanup, onMount } from "solid-js"
import { dialog } from "electron"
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

      let lastAuto = 0
      const autoRefresh = () => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return
        if (Date.now() - lastAuto < 30_000) return
        lastAuto = Date.now()
        void refreshFast()
      }
      onMount(() => {
        const id = setInterval(autoRefresh, 30_000)
        const onVisible = () => {
          if (typeof document !== "undefined" && document.visibilityState === "visible") autoRefresh()
        }
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible)
        onCleanup(() => {
          clearInterval(id)
          if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible)
        })
      })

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
  },
  // Electron main 进程：原生目录选择框
  main(ctx) {
    ctx.provide(PickDir, {
      pick: async () => {
        const result = await dialog.showOpenDialog({ properties: ["openDirectory"] })
        return result.canceled || result.filePaths.length === 0 ? "" : result.filePaths[0]
      },
    })
  },
})
