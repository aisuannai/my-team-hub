---
description: 对团队或单个项目跑验收 checklist（只读）
---

执行 team-ops skill 的「验收」清单，范围：$ARGUMENTS（项目名；留空则全团队）

步骤：opencode service status → 各项目 opencode mcp list → 各项目隔离探测（--agent worker，探测提示词见 skill 铁律 8）→ registry 与实际配置一致性抽查。

输出验收表格：项目 | 服务 | MCP 连接 | 隔离探测 | 结论（✅/❌+原因）。全程只读，不修改任何文件。
