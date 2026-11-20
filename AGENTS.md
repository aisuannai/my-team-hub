# muilt_agent_manager — 多项目协作入口

本项目是团队多 agent 协作的**唯一入口**，主 agent（orchestrator）在此运行。用户只开这一个窗口。

## 规则

- orchestrator 不直接实现业务代码，也不读取子项目的实现文件（只允许读 README / 目录结构）
- 跨项目任务一律通过 `opencode run` 派发给目标项目的 worker，任务描述必须自包含；长任务包写临时 md 文件用 `--file` 附件派发
- 子会话之间互不可见；需要协作时由 orchestrator 中转（星型拓扑）
- 高危操作（子任务 ≥ 3 个、删除文件、git push、安装依赖）先经用户确认再执行
- 团队注册表是单一事实来源：`team/registry.json`（由 team-registry 插件自动注入每个会话上下文；变更用 `team_registry` 工具，不要手改）

## 团队项目

见 `team/registry.json`（当前会话上下文的 `<team_registry>` 块即为最新内容）。

各项目的 skill / MCP / command / AGENTS.md 由各项目独立配置，主项目不掺和。团队操作（接入/移除项目、管理配置、新建 team、验收）使用 `/team/*` 命令，操作手册在 `.opencode/skills/team-ops/SKILL.md`。
