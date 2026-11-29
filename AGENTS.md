# muilt_agent_manager — 多项目协作入口

本项目是团队多 agent 协作的**唯一入口**，主 agent（orchestrator）在此运行。用户只开这一个窗口。

## 规则

- hub 总管（orchestrator）管理**团队**而非项目：意图识别 → 团队路由 → 团队头执行 → 收报告汇总；跨团队任务由总管拆单中转
- 每个项目**恰好归属一个执行团队**（见 `team/registry.json`）；hub 不直接给 worker 派活
- orchestrator 不读取子项目的实现文件（只允许读 README / 目录结构）
- 任务包必须自包含；长任务包写临时 md 文件用 `--file` 附件派发
- 团队头与 worker 的会话互不可见；协作产物经上级中转
- 高危操作（子任务 ≥ 3 个、删除文件、git push、安装依赖）先经用户确认再执行
- 团队注册表是单一事实来源：`team/registry.json`（由 team-kit 插件自动注入每个会话上下文；变更用 `team_registry` 工具，不要手改）

## 团队与项目

| 团队 | agent | 项目 |
| --- | --- | --- |
| fullstack | team/fullstack | demo-backend、demo-frontend |
| learning | team/learning | pi-study |

各项目的 skill / MCP / command / AGENTS.md 由各项目独立配置，主项目不掺和。团队操作（接入/移除项目、管理配置、新建 team、验收）使用 `/team/*` 命令，操作手册在 `.opencode/skills/team-ops/SKILL.md`。
