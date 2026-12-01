import { For, Show, createEffect, createResource, createSignal } from "solid-js"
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

    // 面板打开时刷新药丸数据
    const origOpen = openPanel
    void origOpen
    void pillRefetch

    function TeamView(props: { client: any; getSession: () => any }) {
      const [reg, refetchReg] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).registry({})
        } catch (e) {
          return { error: e?.message ? (e.message + " | " + JSON.stringify(e).slice(0, 300)) : JSON.stringify(e) }
        }
      })
      const [status, refetchStatus] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).status({})
        } catch (e) {
          return { error: e?.message ? (e.message + " | " + JSON.stringify(e).slice(0, 300)) : JSON.stringify(e) }
        }
      })
      const [sessions, refetchSessions] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).sessions({})
        } catch (e) {
          return { error: e?.message ? (e.message + " | " + JSON.stringify(e).slice(0, 300)) : JSON.stringify(e) }
        }
      })
      // 模型候选列表（`opencode models`），供项目卡片下拉使用
      const [models, refetchModels] = createResource<any>(async () => {
        try {
          return await props.client.rpc(TeamKit).models({})
        } catch (e) {
          return { models: [], error: String(e?.message ?? e) }
        }
      })
      const refetchAll = () => {
        const run = (r: any) => (typeof r === "function" ? r() : r?.refetch?.())
        void Promise.all([run(refetchReg), run(refetchStatus), run(refetchSessions), run(refetchModels), run(pillRefetch)]).then(
          () => setFetchedAt(new Date().toLocaleTimeString()),
        )
      }
      const [fetchedAt, setFetchedAt] = createSignal("")

      // GUI 只触发命令，实际流程（模板生成/registry 登记/隔离验收）由当前会话的 agent 执行
      const [newPath, setNewPath] = createSignal("")
      const [lastAction, setLastAction] = createSignal("")
      const sendCommand = async (text: string) => {
        const session = props.getSession()
        if (!session) {
          setLastAction("⚠ 没有可用的当前会话")
          return
        }
        try {
          await session.server.client.session.prompt({ sessionID: session.id, text })
          setLastAction(`✓ 已发送到当前会话：${text}`)
          setTimeout(refetchAll, 1500)
        } catch (e) {
          setLastAction(`✗ 发送失败：${e?.message ?? String(e)}`)
        }
      }
      const addProject = () => {
        const p = newPath().trim()
        if (!p) return
        sendCommand(`/team/add-project ${p}`)
        setNewPath("")
      }
      // 浏览：调 main 进程原生目录选择框；失败（如 web 端）则静默禁用
      const browse = async () => {
        try {
          const p = await ctx.main(PickDir).pick()
          if (p) setNewPath(p)
        } catch {}
      }
      const btnStyle =
        "cursor:pointer; border:1px solid rgba(128,128,128,0.45); background:rgba(128,128,128,0.12); color:inherit; border-radius:6px; padding:2px 10px"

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
          setLastAction("⚠ 请至少勾选一个项目（复选框）")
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
          setTimeout(refetchAll, 500)
        } catch {}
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
        } catch (e) {
          setLastAction(`✗ 保存失败：${e?.message ?? String(e)}`)
        }
        setEditingTeam("")
        setTimeout(refetchAll, 300)
      }
      // 项目模型：下拉即改 registry（项目自己的 .opencode 配置若另有 model 仍然优先）
      const setProjectModel = async (name: string, model: string) => {
        try {
          await props.client.rpc(TeamKit).updateProject({ name, model })
          setLastAction(model ? `✓ ${name} 默认模型 → ${model}` : `✓ 已清除 ${name} 的默认模型`)
        } catch (e) {
          setLastAction(`✗ 保存模型失败：${e?.message ?? String(e)}`)
        }
        setTimeout(refetchAll, 300)
      }

      return (
        <div style="padding:12px; font-size:12px; overflow:auto; height:100%">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px">
            <strong>Team</strong>
            <span style="opacity:0.5; margin-left:8px">{fetchedAt()}</span>
            <button
              type="button"
              style="cursor:pointer; border:1px solid rgba(128,128,128,0.45); background:rgba(128,128,128,0.12); color:inherit; border-radius:6px; padding:2px 10px"
              onClick={refetchAll}
            >
              刷新
            </button>
          </div>

          <Show when={reg()?.error}>
            <div style="color:#e8a; margin-bottom:8px">RPC 错误：{String(reg()?.error)}</div>
          </Show>

          <div style="display:flex; gap:6px; margin-bottom:10px">
            <input
              type="text"
              value={newPath()}
              onInput={(e) => setNewPath(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addProject()
              }}
              placeholder="新项目目录，如 D:/code/work/api，回车或点接入"
              style="flex:1; background:rgba(128,128,128,0.12); border:1px solid rgba(128,128,128,0.45); color:inherit; border-radius:6px; padding:4px 8px"
            />
            <button type="button" style={btnStyle} onClick={browse} title="打开系统目录选择框">
              浏览…
            </button>
            <button type="button" style={btnStyle} onClick={addProject}>
              接入
            </button>
          </div>

          <Show when={!reg.loading || reg()}>
            <For each={Object.entries(reg()?.projects ?? {})}>
              {([name, p]: any) => {
                const st = () => (status()?.projects ?? []).find((x: any) => x.name === name)
                return (
                  <div
                    style="border:1px solid rgba(128,128,128,0.35); border-radius:8px; padding:8px 10px; margin-bottom:8px"
                  >
                    <div style="display:flex; justify-content:space-between; align-items:center">
                      <span style="font-weight:600">{name}</span>
                      <span style="display:flex; gap:6px">
                        <button
                          type="button"
                          style={btnStyle}
                          title="跑验收 checklist（隔离探测 + MCP 健康检查）"
                          onClick={() => sendCommand(`/team/verify ${name}`)}
                        >
                          验收
                        </button>
                        <button
                          type="button"
                          style={btnStyle}
                          title="从团队移除（清 registry，目录默认保留）"
                          onClick={() => sendCommand(`/team/remove-project ${name}`)}
                        >
                          移除
                        </button>
                      </span>
                    </div>
                    <div style="opacity:0.7; margin:2px 0">{p.directory}</div>
                    <div style="margin:4px 0">{p.description}</div>
                    <div style="display:flex; gap:6px; align-items:center; margin:6px 0; flex-wrap:wrap">
                      <span style="opacity:0.75">模型</span>
                      <select
                        ref={(el) => {
                          createEffect(() => {
                            const v = st()?.projectModel ?? st()?.model ?? ""
                            if (el.value !== v) el.value = v
                          })
                        }}
                        onChange={(e) => {
                          void setProjectModel(name, e.currentTarget.value)
                        }}
                        style="max-width:340px; background:var(--v2-background-bg-layer-02, rgba(128,128,128,0.12)); color:var(--v2-text-text-base, inherit); border:1px solid var(--v2-border-border-base, rgba(128,128,128,0.45)); border-radius:6px; padding:2px 6px"
                      >
                        <option
                          value=""
                          style="background:var(--v2-background-bg-layer-02, #2b2b2b); color:var(--v2-text-text-muted, #999)"
                        >
                          （未配置）
                        </option>
                        <For
                          each={(() => {
                            const list: string[] = models()?.models ?? []
                            const cur = st()?.projectModel ?? st()?.model ?? ""
                            return cur && !list.includes(cur) ? [cur, ...list] : list
                          })()}
                        >
                          {(m) => (
                            <option
                              value={m}
                              style="background:var(--v2-background-bg-layer-02, #2b2b2b); color:var(--v2-text-text-base, #ddd)"
                            >
                              {m}
                            </option>
                          )}
                        </For>
                      </select>
                      <span style="opacity:0.55">
                        {st()?.projectModel
                          ? "项目配置优先"
                          : st()?.model
                            ? "来自注册表"
                            : "未配置，派发会报错"}
                      </span>
                    </div>
                    <Show when={(p.capabilities ?? []).length}>
                      <div style="display:flex; flex-wrap:wrap; gap:4px; margin:4px 0">
                        <For each={p.capabilities ?? []}>
                          {(c) => (
                            <span
                              style="background:rgba(128,128,128,0.15); border:1px solid rgba(128,128,128,0.4); border-radius:10px; padding:1px 8px; color:inherit"
                            >
                              {c}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={(st()?.mcp ?? []).length}>
                      <div style="display:flex; flex-wrap:wrap; gap:4px; margin:4px 0">
                        <For each={st()?.mcp ?? []}>
                          {(m: any) => (
                            <span
                              style={`border-radius:10px; padding:1px 8px; color:inherit; ${
                                m.disabled
                                  ? "background:rgba(128,128,128,0.1); border:1px solid rgba(128,128,128,0.35); opacity:0.55"
                                  : "background:rgba(74,222,128,0.14); border:1px solid rgba(74,222,128,0.5)"
                              }`}
                            >
                              {m.disabled ? "○" : "✓"} {m.name}
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={(st()?.skills ?? []).length}>
                      <div style="opacity:0.75">skills: {(st()?.skills ?? []).join(", ")}</div>
                    </Show>
                  </div>
                )
              }}
            </For>
          </Show>

          <div style="font-weight:600; margin:10px 0 4px">团队</div>
          <For each={Object.entries(reg()?.teams ?? {})}>
            {([tname, t]: any) => (
              <div style="padding:3px 0; border-bottom:1px dashed rgba(128,128,128,0.3)">
                <div style="display:flex; justify-content:space-between; align-items:center">
                  <span>
                    <strong>{tname}</strong>
                    <span style="opacity:0.6"> · {t.projects.join(", ")}</span>
                  </span>
                  <span style="display:flex; gap:6px">
                    <button
                      type="button"
                      style={btnStyle}
                      onClick={() => startEditTeam(tname, t.projects ?? [])}
                    >
                      编辑
                    </button>
                    <button type="button" style={btnStyle} onClick={() => switchTeam(tname)}>
                      切换
                    </button>
                  </span>
                </div>
                <Show when={editingTeam() === tname}>
                  <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin:6px 0 2px">
                    <For each={Object.keys(reg()?.projects ?? {})}>
                      {(pn) => (
                        <label style="display:flex; gap:3px; align-items:center; cursor:pointer">
                          <input
                            type="checkbox"
                            checked={editSel().includes(pn)}
                            onChange={() => toggleEditMember(pn)}
                          />
                          {pn}
                        </label>
                      )}
                    </For>
                    <button
                      type="button"
                      style={btnStyle}
                      onClick={() => {
                        void saveTeam()
                      }}
                    >
                      保存
                    </button>
                    <button type="button" style={btnStyle} onClick={() => setEditingTeam("")}>
                      取消
                    </button>
                  </div>
                </Show>
              </div>
            )}
          </For>
          <div style="display:flex; gap:6px; margin:8px 0 4px; flex-wrap:wrap; align-items:center">
            <input
              type="text"
              value={teamName()}
              onInput={(e) => setTeamName(e.currentTarget.value)}
              placeholder="新团队名"
              style="width:110px; background:rgba(128,128,128,0.12); border:1px solid rgba(128,128,128,0.45); color:inherit; border-radius:6px; padding:4px 8px"
            />
            <For each={Object.keys(reg()?.projects ?? {})}>
              {(pn) => (
                <label style="display:flex; gap:3px; align-items:center; cursor:pointer">
                  <input
                    type="checkbox"
                    checked={teamProjects().includes(pn)}
                    onChange={() => toggleTeamProject(pn)}
                  />
                  {pn}
                </label>
              )}
            </For>
            <button type="button" style={btnStyle} onClick={createTeam}>
              新建
            </button>
          </div>
          <Show when={lastAction()}>
            <div style="opacity:0.85; margin:2px 0 6px">{lastAction()}</div>
          </Show>

          <div style="font-weight:600; margin:10px 0 4px">最近会话</div>
          <Show
            when={!sessions.loading || sessions()}
            fallback={<div style="opacity:0.6">加载中…</div>}
          >
            <For each={sessions()?.sessions ?? []}>
              {(s: any) => (
                <div style="padding:3px 0; border-bottom:1px dashed rgba(128,128,128,0.3)">
                  <span>{s.outcome === "succeeded" ? "✅" : s.outcome === "failed" ? "❌" : "•"} </span>
                  {s.title}
                  <span style="opacity:0.5"> · {String(s.directory).split("\\").pop()}</span>
                </div>
              )}
            </For>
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
  },
})

