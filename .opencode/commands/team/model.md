---
description: 设置/清除子项目默认模型（写 registry），派发时自动读取
---

先加载 team-ops skill。参数：$ARGUMENTS（格式：`<项目名> <provider/model>` 或 `<项目名> --clear`）

执行步骤：

1. 用 `team_registry` 工具（action=list）确认项目已登记，读出当前 `model` 值
2. 若参数是 `--clear`：`team_registry`（action=model，model=""），清除注册表默认值
3. 否则先校验模型存在：`opencode models | grep -Fxq "<provider/model>"`
   - 不存在 → 停止，列出 `opencode models | grep <关键词>` 的相近项，不要写入
4. `team_registry`（action=model，name=<项目名>，model=<provider/model>）写入
5. 检查该项目 `.opencode/opencode.json` 是否已显式配置 `model`：
   - 有：明确提示「项目配置优先，刚写入的注册表值不会生效」，并给出文件路径
   - 无：确认注册表值为生效值
6. 汇报：项目 / 旧值 → 新值 / 生效值 / 来源

铁律：

- **不要修改子项目 `.opencode/opencode.json` 的 model**（项目配置由项目自己维护，hub 只写注册表）
- 不提供全局默认模型：两边都没配时派发会直接报错，这是有意为之，不要用某个"默认模型"绕过
- 派发统一走 `bin/team-dispatch`（自动按「项目配置 > 注册表」解析并校验），禁止裸 `opencode run`
