---
name: Team Ops
description: 多 agent 团队的操作手册：接入/移除项目、管理子项目 skill 与 MCP、新建 team 模式、验收。执行任何 /team 命令前加载。
---

# 多 Agent 团队操作手册

本团队以 `my-team-hub` 为唯一入口（orchestrator），子项目各自持有独立的 `.opencode/` 配置。注册表 `team/registry.json` 是单一事实来源，由 team-registry 插件自动注入会话上下文。

## 铁律（历史踩坑沉淀，违反任何一条都会翻车）

0. **进程清理只许按记录的 PID 精确停止**，严禁按名称批量杀（如 `Stop-Process node`）——实测曾误杀机器上所有 node 服务
1. **子项目必须在 manager 的同级或独立目录**，绝不能放进 manager 子目录——OpenCode 配置按目录向上合并，放里面会继承主项目配置，隔离失效。
2. **MCP 版本一律 pin 具体版本号**（如 `@playwright/mcp@0.0.86`），`@latest` 会漂移导致连接失败（实测 exit 255）。
3. **按需安装**：子项目只配置它真正需要的 MCP/skill；不需要的全局件用「同名重声明 + `disabled: true`」在项目级覆盖。**hub 自己的全局裁剪属机器本地事务**：`.opencode/opencode.json` 入库版不含 `mcp` 段；本机如需裁剪全局 MCP，在本地把同名 disabled 条目加回该文件后执行 `git update-index --skip-worktree .opencode/opencode.json`（git 永久无视此文件的本地改动）；之后 `git pull` 若报该文件冲突，先 `--no-skip-worktree` 再 stash/pull/恢复。
4. **worker.md 必须带权限基线**：deny `git push *`、deny `webfetch`（按需调整），mode: primary，汇报四项格式固定。
5. **派发优先走插件工具 `team.dispatch`**：在 `execute` 里调用 `tools.team.dispatch({ tasks, concurrency })`。同一项目/团队的任务自动排队（防同工作树冲突）；支持单任务 `timeoutMs`（超时中断并标记 `timeout`）、`sessionID` 续聊、`format: text|json|patch`；结果超 4KB 自动落盘到 `team/dispatch-out/`，回执只带路径 + 200 字摘要。需要长任务包或插件不可用时才写临时 md 文件走 CLI 兜底。每次派发完成（成功/失败/超时）都会在 `team/dispatch-out/runs.jsonl` 追加一行；用 `node bin/team-status.mjs` 查看，不要只看会话列表。
6. **CLI 兜底命令**：`node bin/team-dispatch.mjs <项目名|团队名> <任务文件> --title "<tX-项目-关键词>" --wait`；派团队头再加 `--hub`。Windows/macOS/Linux 通用（Node ≥20）。模型按「registry（hub/GUI 选定）> 项目 `.opencode` 默认值」；团队头按「`teams.model` > hub 配置」；两处都没有直接报错。**禁止裸 `opencode run`**。插件派发的默认并发是 2、上限 8（`DISPATCH_MAX_CONCURRENCY`），CLI 不做并发限制。
7. **确认分级**：子任务 ≥3、删文件、git push、装依赖 → 先用 question 工具征得用户确认；其余直接派发。
8. **验收探测**：任何配置变更后跑 `opencode mcp list` + 隔离探测（见下），不要凭感觉认为配置生效。

## 操作清单

### 接入新项目（/team/add-project）

1. 确认目标目录存在且在 manager 之外（铁律 1）
2. 从 `team/templates/` 生成四件套：`AGENTS.md`、`.opencode/opencode.json`、`.opencode/agents/worker.md`、`.opencode/skills/<约定>/SKILL.md`，占位符按项目实际填写；MCP 只配需要的，pin 版本（铁律 3/2）
3. 项目没有 git 仓库则 `git init`
4. 用 `team_registry` 工具登记（action=add，capabilities 写清可承接的任务类型），并设项目默认模型（action=model；先用 `opencode models` 校验模型存在）
   - 模型写在 registry，不写进项目 `.opencode/opencode.json`；只有项目需要独立覆盖时才由项目自己加 `model` 字段
   - 使用的是 `team/templates/opencode.json` 里的 `$modelNote` 说明，不是模板里的功能字段
   - `team_registry action=add/update` 会自动在该项目写 `.opencode/team-hub.json`：`{ "hub": "<hub 绝对路径>" }`，并把 `team-hub.json` 加进项目的 `.opencode/.gitignore`。插件靠它识别“这是哪个 hub 的子项目”，并阻止把子项目再初始化成 hub；如果工具没写成功，手动补上
5. 验收：该项目目录跑 `opencode mcp list` 确认连接状态；跑隔离探测：
   `opencode run --agent worker "不要修改任何文件。只汇报：1) 可用 MCP server 及工具名 2) 可加载 skill 列表 3) 一句话角色自述 4) AGENTS.md 第一行" --auto`
   核对：只出现本项目配置的东西；负向判据（别的项目的件）不出现
6. 向用户汇报：生成的文件清单、registry 变更、探测结果

### 移除项目（/team/remove-project）

1. 用 `team_registry` 工具（action=remove）清登记
2. 删除该项目 `.opencode/team-hub.json`（如果存在）
3. 用 question 问用户：是否删除目录？默认保留（git 历史在）

### 管理子项目 skill/MCP（/team/manage）

1. 读该项目 `.opencode/opencode.json` 现状
2. 按「按需安装」增删：新增 MCP 必须 pin 版本；新增 skill 落 `.opencode/skills/<id>/SKILL.md` 并更新项目 permissions 的 allow
3. 改完必跑 `opencode mcp list`（该项目目录）验证，再按需跑隔离探测
4. 同步更新 registry 该项目的 notes 字段（用 team_registry 工具）

### 设置项目或团队模型（/team/model）

1. `team_registry`（action=list）确认目标存在，读出当前 `model`
2. 校验模型可用：`opencode models | grep -Fxq "<provider/model>"`；不存在就停下并列出相近项
3. `team_registry`（action=model，name=<项目> 或 team=<团队>，model=<provider/model>）写入；`--clear` 传空串清除
4. 若是项目且该项目 `.opencode/opencode.json` 已显式配置 `model`：提示「项目默认模型 = X；registry 值优先生效，清除 registry 后会回落到 X」
5. 若是团队：提醒已生成的团队头 agent 需要把 frontmatter 的 `model:` 同步成新值（或重新 `/team/new`）
6. 铁律：**不改子项目 `.opencode` 里的 model**；注册表是 hub 的显式选择，**优先于项目自己的默认值**；清除注册表值后自动回落到项目默认。两边都没有时派发直接报错

### 新建 team 模式（/team/new）

1. 用 `team_registry` 工具登记 `teams.<name>`（projects 子集）
2. 从 `team/templates/team-agent.md` 生成 `.opencode/agents/team/<name>.md`，填入 team 名；若 `teams.<name>.model` 有值，把 `{{TEAM_MODEL_LINE}}` 替换成 `model: <provider/model>`，否则删除该行
3. 告知用户切换方式：TUI 里 `/agent team/<name>`，或 API switchAgent

### 验收（/team/verify）

对指定项目或全团队执行：服务健康（`opencode service status`）→ 各项目 `opencode mcp list` → 隔离探测（铁律 8 的命令）→ 汇总通过/失败表格。全程只读，不改文件。完整版标准见 TEST_PLAN.md。
