---
description: 设置/清除项目或团队默认模型（写 registry），派发时自动读取
---

先加载 team-ops skill。参数：$ARGUMENTS（格式：`<项目名或团队名> <provider/model>` 或 `<名称> --clear`）

执行步骤：

1. 用 `team_registry` 工具（action=list）确认目标是项目还是团队，读出当前 `model` 值
2. 若参数是 `--clear`：`team_registry`（action=model，model=""），清除注册表默认值
3. 否则先校验模型存在：`opencode models`（Windows 用 `Select-String -SimpleMatch` 代替 grep）
   - 不存在 → 停止，列出相近项，不要写入
4. 项目：`team_registry`（action=model，name=<项目名>，model=<provider/model>）写入；团队：`team_registry`（action=model，team=<团队名>，model=<provider/model>）写入
5. 若是项目，检查该项目 `.opencode/opencode.json` 是否已显式配置 `model`：
   - 有：提示「项目默认模型 = X；当前 registry 值优先，清除 registry 后会回落到 X」
   - 无：确认 registry 值为生效值；清除后派发会报错
6. 若是团队，提醒用户同步已生成的 `.opencode/agents/team/<团队>.md` frontmatter 的 `model` 行（或重新 `/team/new`）
7. 汇报：目标 / 旧值 → 新值 / 生效值 / 来源

铁律：

- **不要修改子项目 `.opencode/opencode.json` 的 model**（项目配置由项目自己维护，hub 只写注册表）
- 不提供全局默认模型：两边都没配时派发会直接报错，这是有意为之，不要用某个"默认模型"绕过
- 派发优先走插件 `team.dispatch`，CLI 兜底；两处共用同一套模型解析（registry/hub 选定 > 项目默认；团队 teams.model > hub 配置），禁止裸 `opencode run`
