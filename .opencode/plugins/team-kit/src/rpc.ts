// TeamKit RPC：server part 实现，GUI part / 外部客户端调用
import { Rpc } from "@opencode/plugin/rpc"

const emptyObject = { type: "object", additionalProperties: false } as const

export const TeamKit = Rpc.define({
  id: "teamkit",
  methods: {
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
    // 最近会话（含派发会话）
    sessions: {
      input: emptyObject,
      output: { type: "object" },
    },
  },
  events: {},
})
