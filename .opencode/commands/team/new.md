---
description: 新建一个 team 模式（嵌套 agent + registry 登记）
---

先加载 team-ops skill，按其「新建 team 模式」清单执行。参数：$ARGUMENTS（格式：<team名> <项目名列表，空格分隔>）

- team_registry 工具登记 teams.<名>（description 让用户给一句话）
- 从 team/templates/team-agent.md 生成 .opencode/agents/team/<名>.md；若 teams.<名>.model 有值，把 `{{TEAM_MODEL_LINE}}` 替换成 `model: <provider/model>`，没有就删除该行
- 告知切换方式：TUI `/agent team/<名>`，或 API switchAgent；切回默认用 /agent orchestrator
- 汇报：生成的文件、registry 变更、切换方法
