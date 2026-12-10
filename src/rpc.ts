// TeamKit RPC：server part 实现，GUI part / 外部客户端调用
import { Rpc } from "@opencode/plugin/rpc"

const emptyObject = { type: "object", additionalProperties: false } as const

export const TeamKit = Rpc.define({
  id: "teamkit",
  methods: {
    // 把当前 location 初始化为 hub（GUI 的“初始化”按钮 / 插件命令共用）
    setup: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 当前 location 的身份：目录 + 是否已是 hub（GUI 判断是否显示初始化入口）
    where: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 用量：OpenCode Go 的 5h / 周 / 月窗口 + 本机 stats
    usage: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 完整注册表（team/registry.json 内容）
    registry: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 各项目聚合状态：MCP 配置、skill 清单
    status: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 最近一次派发的工作流快照（事件 workflow 会持续推送更新）
    workflow: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 派发记录（runs.jsonl + 旧 status.json），GUI 任务进度用
    runs: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 最近会话（含派发会话）
    sessions: {
      input: emptyObject,
      output: { type: "object" },
    },
    // 更新项目默认模型（GUI 下拉用）。model 传空串表示清除。
    updateProject: {
      input: {
        type: "object",
        properties: {
          name: { type: "string" },
          model: { type: "string" },
        },
        required: ["name", "model"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    // 可用模型列表（GUI 下拉数据源，来自 `opencode models`）
    models: {
      input: emptyObject,
      output: { type: "object" },
    },

    // 更新团队成员（GUI 编辑团队用）
    updateTeam: {
      input: {
        type: "object",
        properties: {
          team: { type: "string" },
          projects: { type: "array", items: { type: "string" } },
          description: { type: "string" },
          model: { type: "string" },
        },
        required: ["team", "projects"],
        additionalProperties: false,
      },
      output: { type: "object" },
    },

  },
  events: {
    // 工作流每次变化都推一版完整快照，GUI 订阅后按事件重绘（不做轮询）
    workflow: {
      schema: { type: "object" },
    },
  },
})
