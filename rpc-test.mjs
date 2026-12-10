// 临时诊断脚本：模拟 GUI 的 RPC 调用路径
import { OpenCode } from "@opencode/client"
import { Rpc } from "@opencode/plugin/rpc"

const TeamKit = Rpc.define({
  id: "teamkit",
  methods: {
    registry: {
      input: { type: "object", additionalProperties: false },
      output: { type: "object" },
    },
  },
  events: {},
})

const client = OpenCode.make({ baseUrl: "http://127.0.0.1:28894" })

console.log("== call registry() 无参数 ==")
try {
  const r = await client.rpc(TeamKit).registry()
  console.log("OK:", JSON.stringify(r).slice(0, 200))
} catch (e) {
  console.log("FAIL:", e?.message ?? String(e), JSON.stringify(e?._tag ?? e?.constructor?.name ?? ""))
}

console.log("== call registry({}) 显式空对象 ==")
try {
  const r = await client.rpc(TeamKit).registry({})
  console.log("OK:", JSON.stringify(r).slice(0, 200))
} catch (e) {
  console.log("FAIL:", e?.message ?? String(e))
}
process.exit(0)
