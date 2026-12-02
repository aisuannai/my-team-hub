// 失败回执摘要（零依赖、纯函数）：
//   team.dispatch 在 worker 会话 state=failed 时，把错误摘要 + 会话错误输出首行
//   写进回执的 error 字段。成功路径不调用、不改变回执结构。
//
// 数据来源优先级：
//   1) idle 消息上的 error.message（执行器直接报错，如 Agent not found）
//   2) 最近一条 assistant / tool 消息上的 error.message（模型或工具失败）
// 只取第一行，避免把整段堆栈塞进回执。

const MAX_CHARS = 240

function errorMessage(err) {
  if (!err) return ""
  if (typeof err === "string") return err
  return String(err.message || err.text || err.error?.message || "")
}

/** 取首个非空行并截断，防止回执被长堆栈撑爆。 */
export function firstLine(text, max = MAX_CHARS) {
  const line =
    String(text ?? "")
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find(Boolean) || ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** 从会话消息里找最贴近失败原因的首行；找不到时给出确定的兜底文案。 */
export function describeSessionFailure(messages, idle) {
  const idleMessage = firstLine(errorMessage(idle?.error))
  if (idleMessage) return `worker 会话失败：${idleMessage}`

  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    const messageError = firstLine(errorMessage(message?.error))
    if (messageError) return `worker 会话失败：${messageError}`
    for (const part of message?.content ?? []) {
      if (part?.type === "tool" && part?.state?.status === "error") {
        const toolError = firstLine(errorMessage(part.state.error))
        if (toolError) return `worker 会话失败：${toolError}`
      }
    }
  }
  return "worker 会话失败：未返回错误信息"
}
