---
description: 汇报团队全貌：registry 摘要、各项目 MCP 连接状态、最近派发会话
---

用 team_registry 工具（action=list）读取注册表，然后：

1. 表格列出：项目 | 目录 | 能力卡 | 已配 MCP/skill（从 notes 解析）
2. 对每个项目目录跑 `opencode mcp list`，标注连接/禁用状态
3. 先跑 `node bin/team-status.mjs --limit 10`，把最近派发状态并入汇报；再列会话。
4. 用 `opencode api get /api/session` 列最近 5 条派发会话（标题、状态、token 用量）
5. 指出任何异常（连接失败、registry 与实际配置不一致）

全程只读，不修改任何文件。
