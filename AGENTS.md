# my-team-hub — 多项目协作入口

本项目是团队多 agent 协作的**唯一入口**，主 agent（orchestrator）在此运行。用户只开这一个窗口。

## 规则

- hub 总管（orchestrator）是**平台不是厨房**：只做指路、派单、查询转办与状态汇总；不回答任何子项目内容问题，不读子项目任何文件（连 README / 目录结构 / git log 都不看），信息面只有注册表和团队头报告
- 一切涉及子项目内容 / 进度的请求（**含纯查询**）由 hub 转成任务单派给团队头；用户也可直接切到 `team/*` 与团队头直聊
- 跨团队拆单暂不支持：需求涉及 ≥ 2 个团队时，hub 只给建议顺序，由用户逐团队推进
- 每个项目**恰好归属一个执行团队**（见 `team/registry.json`）；hub 不给 worker 派活
- 团队头可依项目 `README` / 目录结构 / `git log`（提交信息）直答进度查询，绝不读实现代码；要更细的内容就派 worker 查询单
- 任务包必须自包含；长任务包写临时 md 文件用 `--file` 附件派发
- **派单一律走 `node bin/team-dispatch.mjs`，禁止裸 `opencode run`**：worker 按「项目 `.opencode` 配置的 model > `registry.json` 的 `projects.<项目>.model`」，团队头按 `teams.<团队>.model`（缺省回落 hub 配置）解析并显式传 `--model`；都没有时**直接报错**（不回落免费模型）。改模型用 `/team/model <项目或团队> <provider/model>`
- 团队头与 worker 的会话互不可见；协作产物经上级中转
- 高危操作（删除文件、git push、安装依赖）先经用户确认再执行
- 团队注册表是单一事实来源：`team/registry.json`（由 team-kit 插件自动注入每个会话上下文；变更用 `team_registry` 工具，不要手改）
- 记忆库钩子：每单结束自动落账到 `options.memory.dir`（缺省同级 `../my-team-memory`），派发逻辑不感知。**`.opencode/opencode.json` 的 `options.memory` 字段按机器本地改**：`dir` 是记忆库路径（可写相对 hub 的路径），`machine` 是机器名；换机器时改这里，钩子失败只写 `.opencode/hook-error.log`，绝不影响派发
- 派单自动带记忆：两个出口（`bin/team-dispatch.mjs` 与 `team.dispatch`）派单前共用一个召回模块，在进程内读 `loadouts/`、`decisions/`、`playbooks/` 标题、目标项目活页的「坑与注意」、最近 7 天 `events/`，把最多 3 张卡 / 500 字的「记忆提醒」附在简报末尾；`inbox/`（含 drafts）永不召回；超时或异常静默跳过，派发不依赖它。装备表格式见记忆库 `loadouts/_TEMPLATE.md`。团队派单按 `team/registry.json` 的 `teams.<团队>.projects` 映射成员项目，成员项目的装备表、坑卡、决策都参与召回（v2-A3）
- 派单回执：`state=failed` 时带 `error`（错误摘要 + worker 会话错误输出首行）；成功回执结构不变（v2-A2）
- 途中查记忆（工具版）：派单后 worker 觉得旧账不够，随时跑 `team-recall "<关键词>" [--project <名>] [--bot <名>] [--limit N]`（等价 `node <hub>/bin/team-recall.mjs ...`；默认 3 张 / 1500 字 / 2 秒，`--limit` 最大 10）；只读、`inbox/` 不进、零 LLM；无命中输出「（无相关记忆）」退出 0，查询失败 stderr 一行「查询失败：<原因>」+ 非零退出码。派单简报里的【记忆提醒】末尾会提示这一入口
- 历史检索走 `/team/history`（`node <记忆库>/scripts/query.mjs <关键词>`，只读、零 token）；**不派 worker 翻记忆库**
- 导入历史会话：用户说导入/补导 → 先 `node <记忆库>/scripts/import-sessions.mjs --dry-run` 出清单，确认后全量，跑完报计数；没建库先 `node bin/team-init-memory.mjs`
- 记忆库读写纪律：`events/`、`inbox/` 只有脚本能写，任何会话不手改卡片；`projects/`、`digest/` 只由日终史官维护
- 日终史官：每晚 23:00 自动跑；手动 `/team/digest`（加 `--backfill` 一次性消化历史卡）；史官只出草稿，不转正（automation 挂在锚点会话 `my-team-memory scribe anchor` 上，勿删）
- 拍板转正：用户对 `inbox/drafts/` 某草稿说「可以/入库」→ 将该文件移入 `decisions/` 并 commit
- 史官整理纪律（v2）：积压整理用 `<记忆库>/scripts/scribe.mjs` 分批 + 断点续跑（`next`/`ack`，进度在 `private/scribe-progress.json`）；场景文件 `projects/*.md` 单文件 ≤256KB，超标的只截不加（`guard`，截断后只许变小）；合并事实按对话发生时间升序（`merge`），晚到的旧事实不覆盖较新结论。三条都可在临时目录用 `scripts/scribe-selftest.mjs` 复现
- 召回统计：派单记账钩子（`remember.mjs`）落账时顺手把命中的卡路径写进 `<记忆库>/stats/recall-hits.jsonl`；GUI「记忆」页签项目卡显示「被带过 N 次」。统计是派发钩子的顺手写，召回仍只读；面板只在初载 + 手动刷新时读

## 团队与项目

见会话注入的 `<team_registry>` 块（`team/registry.json`，单一事实来源）。本文件不维护静态团队清单；接入/移除项目用 `/team/add-project`、`/team/remove-project`，新建 team 用 `/team/new`。

各项目的 skill / MCP / command / AGENTS.md 由各项目独立配置，主项目不掺和。团队操作（接入/移除项目、管理配置、新建 team、验收）使用 `/team/*` 命令，操作手册在 `.opencode/skills/team-ops/SKILL.md`。
