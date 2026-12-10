// @ts-nocheck
/** @jsxImportSource @opentui/solid */
// Team Kit 的 TUI 面板：/team-panel 打开只读总览（当前目录、项目、Go 用量、最近派发）。
// 只读：不在 TUI 里做派发/写操作，避免和 GUI/orchestrator 的权限模型打架。
import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { TeamKit } from "./rpc"

const UI = {
  base: "#e2e8f0",
  muted: "#94a3b8",
  faint: "#64748b",
  accent: "#7dd3fc",
  success: "#4ade80",
  warning: "#fbbf24",
  danger: "#f87171",
}

function fmtNum(n) {
  n = Number(n || 0)
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function resetIn(iso, now) {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return "重置时间未知"
  const d = t - now
  if (d <= 0) return "即将重置"
  const days = Math.floor(d / 86_400_000)
  const hours = Math.floor((d % 86_400_000) / 3_600_000)
  const mins = Math.floor((d % 3_600_000) / 60_000)
  if (days > 0) return `${days}天${hours}小时`
  if (hours > 0) return `${hours}小时${mins}分`
  return `${Math.max(1, mins)}分`
}

function bar(percent) {
  const n = Math.max(0, Math.min(10, Math.round(Number(percent || 0) / 10)))
  return "█".repeat(n) + "░".repeat(10 - n)
}

function meterColor(percent) {
  const p = Number(percent || 0)
  if (p >= 90) return UI.danger
  if (p >= 70) return UI.warning
  return UI.success
}

function TeamPage(props: { ctx: any; tick: () => number }) {
  const ctx = props.ctx
  const [data, setData] = createSignal<any>({})
  const [now, setNow] = createSignal(Date.now())

  const rpc = (method: string) => {
    const directory = ctx.location?.directory ?? process.cwd()
    return ctx.client.rpc(TeamKit)[method]({}, { location: directory ? { directory } : undefined })
  }

  // 每个分区的请求独立更新：某个 RPC 挂起/失败不会拖住其他分区
  const apply = (key: string, promise: Promise<any>) => {
    promise
      .then((value) => setData((d) => ({ ...d, [key]: value })))
      .catch(() => {})
  }

  const load = () => {
    apply("registry", rpc("registry"))
    apply("status", rpc("status"))
    apply("usage", rpc("usage"))
    apply("runs", rpc("runs"))
  }

  onMount(() => {
    load()
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    const poll = setInterval(load, 60_000)
    onCleanup(() => {
      clearInterval(timer)
      clearInterval(poll)
    })
  })

  let firstTick = true
  createEffect(() => {
    props.tick()
    if (firstTick) {
      firstTick = false
      return
    }
    load()
  })

  const hubDir = () => {
    try {
      return process.cwd()
    } catch {
      return ctx.location?.directory ?? "当前目录"
    }
  }
  const projects = () => Object.keys(data().registry?.projects ?? {})
  const teams = () => Object.keys(data().registry?.teams ?? {})
  const usage = () => data().usage
  const plan = () => usage()?.plan
  const local = () => usage()?.local?.today
  const runs = () => (data().runs?.runs ?? []).slice(0, 5)
  const registryPending = () => data().registry === undefined

  const Meters = () => (
    <Show
      when={plan()?.available}
      fallback={
        <text fg={usage()?.plan ? UI.warning : UI.faint}>
          {usage()?.plan ? `读取 Go 用量失败：${plan()?.error ?? "未知错误"}` : "正在读取用量…"}
        </text>
      }
    >
      <For
        each={[
          { key: "rolling", label: "5 小时" },
          { key: "weekly", label: "本周" },
          { key: "monthly", label: "本月" },
        ]}
      >
        {(row: any) => {
          const m = () => plan()?.[row.key] ?? {}
          const pct = () => Math.max(0, Math.min(100, Math.round(Number(m()?.percent ?? 0))))
          return (
            <text fg={meterColor(pct())}>
              {`${row.label.padEnd(6)} ${String(pct()).padStart(3)}%  ${bar(pct())}  剩余 ${
                100 - pct()
              }%  ${resetIn(m()?.resetsAt, now())}`}
            </text>
          )
        }}
      </For>
    </Show>
  )

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <text fg={UI.accent}>{`Team  hub · ${hubDir()}`}</text>
      <text fg={UI.faint}>每分钟自动刷新 · Ctrl+R 刷新 · Esc 返回</text>

      <text fg={UI.muted}>项目</text>
      <Show
        when={!registryPending()}
        fallback={<text fg={UI.faint}>读取 registry…</text>}
      >
        <Show when={projects().length} fallback={<text fg={UI.faint}>还没有接入项目（/team/add-project）</text>}>
          <For each={projects()}>
            {(name) => {
              const p = () => data().registry?.projects?.[name] ?? {}
              return <text fg={UI.base}>{`  ${name.padEnd(16)} ${p()?.directory ?? ""}`}</text>
            }}
          </For>
        </Show>
      </Show>

      <text fg={UI.muted}>团队</text>
      <Show
        when={!registryPending()}
        fallback={<text fg={UI.faint}>读取 registry…</text>}
      >
        <Show when={teams().length} fallback={<text fg={UI.faint}>还没有建团队（/team/new）</text>}>
          <For each={teams()}>
            {(name) => {
              const t = () => data().registry?.teams?.[name] ?? {}
              return <text fg={UI.base}>{`  ${name}  ${(t()?.projects ?? []).join(", ")}`}</text>
            }}
          </For>
        </Show>
      </Show>

      <text fg={UI.muted}>OpenCode Go 用量</text>
      <Meters />

      <text fg={UI.muted}>本机今日</text>
      <Show when={local()} fallback={<text fg={UI.faint}>{usage()?.local?.error ?? "暂无数据"}</text>}>
        <text fg={UI.base}>
          {`  会话 ${local()?.sessions ?? 0} · 提问 ${local()?.prompts ?? 0} · Token ${fmtNum(
            (local()?.tokens?.input ?? 0) + (local()?.tokens?.output ?? 0),
          )} · 缓存读 ${fmtNum(local()?.tokens?.cacheRead ?? 0)}`}
        </text>
      </Show>

      <text fg={UI.muted}>最近派发</text>
      <Show when={runs().length} fallback={<text fg={UI.faint}>{data().runs ? "暂时没有派发记录" : "读取中…"}</text>}>
        <For each={runs()}>
          {(r) => (
            <text fg={r.state === "succeeded" ? UI.success : r.state === "failed" ? UI.danger : UI.warning}>
              {`  ${String(r.target ?? "").padEnd(16)} ${String(r.state ?? "").padEnd(10)} ${Math.round(
                (r.elapsedMs ?? 0) / 1000,
              )}s`}
            </text>
          )}
        </For>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "team-kit-tui",
  setup(ctx) {
    const [tick, setTick] = createSignal(0)
    const disposePage = ctx.ui.router.register({
      name: "team",
      render: () => <TeamPage ctx={ctx} tick={tick} />,
    })
    try {
      ctx.ui.slot({
        append: "sidebar.footer",
        render: () => <text fg="#7dd3fc">Team · /team-panel</text>,
      })
    } catch {}

    ctx.keymap.layer(() => ({
      mode: "global",
      enabled: true,
      commands: [
        {
          id: "team.open",
          title: "Team",
          description: "打开 Team 总览（项目 / 团队 / 用量 / 派发）",
          group: "Team",
          bind: "ctrl+x t",
          slash: { name: "team-panel" },
          palette: true,
          run: () => ctx.ui.router.navigate({ type: "plugin", name: "team" }),
        },
        {
          id: "team.refresh",
          title: "刷新 Team",
          description: "重新读取 Team 总览",
          group: "Team",
          bind: "ctrl+r",
          run: () => setTick((v) => v + 1),
        },
      ],
    }))

    return () => {
      try {
        disposePage()
      } catch {}
    }
  },
})
