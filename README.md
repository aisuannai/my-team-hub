# my-team-hub — OpenCode 多 Agent 团队协作 Kit

## Overview

my-team-hub turns several unrelated code repositories on one machine into a coordinated AI development team, built entirely on OpenCode's native agents, commands, plugins, permissions and `opencode run`. One orchestrator window routes work to per-project team leads, which spawn disposable workers; configuration, context and permissions stay isolated per project. A file-based team memory layer records every dispatch automatically, so work history survives across sessions and machines. MIT licensed, no npm package required — clone the repo and run.

把一台电脑上的多个代码项目，组织成一支**有编制、有纪律的 AI 开发团队**：一个 hub 总管窗口统一入口，各项目自带独立的 agent / skill / MCP 配置，任务派发、结果中转、状态汇总全自动，干过的活还会自动记进团队记忆库。全部基于 **OpenCode 原生机制**，只加了一个跨平台派发脚本和一个记忆库钩子。

```bash
git clone <本仓库地址> <你的目录>
cd <你的目录>
opencode
```

> 详细安装步骤（前置要求、模型登录、GUI 面板激活、升级方式）见 [INSTALL.md](INSTALL.md)。

---

## 为什么做这个

同时维护几个项目时，真正的麻烦通常不是「AI 不会写代码」，而是三件事：

1. **单子有去无回**：派出去的任务做没做、改了什么、为什么失败，散落在不同会话里，找不回来。
2. **经验随会话蒸发**：上周怎么做的分页、上次那个坑怎么绕的，换个会话就归零，只能重新花 token 问一遍。
3. **多项目互相污染**：所有项目挤在一个会话里，上下文越来越重，配置、MCP、skill 互相串；一个项目的问题能带偏另一个项目。

my-team-hub 把这三件事分别用「星型派发 + 三层隔离」「文件记忆库」「每项目独立配置」解决，全部落在 OpenCode 原生机制上，不引入另一套平台。

## 它解决什么问题

| 你的处境 | 没有它 | 有了它 |
| --- | --- | --- |
| 项目多、agent 会话乱 | 一个窗口里什么都干，上下文爆炸 | 一个 hub 入口，按项目/团队派发，主会话只见摘要 |
| 任务派出去没回音 | 靠翻会话历史猜 | `status.json` + 回执 + 自动落账，做完有记录 |
| 经验留不下来 | 换会话就忘，重复问、重复踩坑 | 每单自动写 L1 事件卡片，`/team/history` 秒查 |
| 配置互相串 | 全局 MCP / skill 到处生效 | 项目级配置加载，同名 agent 也互不串扰 |
| 换电脑重来 | 手工复制一堆配置 | 照 INSTALL 走；记忆库一条命令重建 |
| 被模型绑死 | 默认模型写死在某处 | 模型不预设，按项目/团队分别解析 |

## 快速上手（四步）

1. **克隆并启动**：`git clone <本仓库地址> && cd <目录> && opencode`，首次用 `/models` 登录你的 provider。
2. **建档**：复制 `team/registry.example.json` 为 `team/registry.json`，然后 `/team/add-project <项目路径>` 逐个接入，`/team/new <团队> <项目...>` 建团队头，`/team/verify` 验收。
3. **建记忆库**：`node bin/team-init-memory.mjs`，再按提示把记忆库路径填进 `.opencode/opencode.json` 的 `options.memory`。
4. **说人话**：对 orchestrator 说「后端加 xx 接口，前端调用它」，剩下的拆单、派发、中转、汇总、落账全自动。

## 架构：星型派发 + 一层记忆

```
你（只开这一个窗口）
 │
 ▼
orchestrator（hub 总管，mode: primary）—— 平台不是厨房
 │   只做四件事：指路 / 派单 / 查询转办 / 状态汇总；不读任何子项目文件
 │
 ├──► team/fullstack（团队头）── 管理 demo-backend、demo-frontend
 │        │   可读项目 README / 目录结构 / git log 直答进度
 │        ▼
 │     worker（一次性子会话）── 只在本项目干活，互不可见
 │
 ├──► team/learning（团队头）── 管理 pi-study
 │        ▼
 │     worker
 │
 └──► 派发钩子（CLI + 插件两个出口）
          ▼
      团队记忆库 my-team-memory/ ── inbox/ + events/ 自动落账，零 token
```

三份隔离保证（均经实测，见 [TEST_PLAN.md](TEST_PLAN.md)）：

1. **配置隔离**：每个项目只加载自己的 skill / MCP / agent / AGENTS.md。同名 agent ID（都叫 `worker`）在各项目内容不同，Location 级配置加载保证互不串扰；全局层的多余 MCP / skill 用「同名重声明 + disabled / permissions deny」在项目级裁剪。
2. **上下文隔离**：worker 会话一次性、互相不可见（默认在 GUI 会话列表可见，便于盯进度）；hub 总管从头到尾不读子项目代码，协作产物经团队头中转，主会话拿到的永远是摘要级信息。
3. **权限分级**：orchestrator 只允许 `team.dispatch` 插件工具、`opencode run / api`、`node bin/team-dispatch.mjs` 与记忆库的只读/初始化脚本，禁 `git push`、禁 subagent；高危操作（删文件、git push、装依赖、子任务 ≥3）必须先经用户确认。

## 团队记忆系统

**为什么**：派发解决了「活有人干」，但「干过什么」仍会随会话消失。记忆库把每次派发的结果变成可检索的本地 Markdown，不依赖任何向量库或云服务。

**怎么做的**：分四层，脚本只写前两层，后两层由日终史官（后续阶段）归纳、人拍板。

| 层 | 目录 | 内容 | 谁写 |
| --- | --- | --- | --- |
| L0 | `inbox/` | 回执 / 对话原文，全量保真 | 脚本自动 |
| L1 | `events/` | 一单一页事件卡片（任务、状态、证据、遗留） | 脚本自动 |
| L2 | `projects/`、`digest/` | 项目活页、月度时间线 | 日终史官（未上线前不写） |
| L3 | `decisions/` | 拍板结论 | 史官起草，人确认后转正 |

**自动记账两个出口**：CLI 派发（`bin/team-dispatch.mjs`）和插件派发（`team.dispatch`）在任务结束后都会 fire-and-forget 调记忆库的 `scripts/remember.mjs`。钩子失败只写 `.opencode/hook-error.log`，绝不影响派发本身。

**检索**：`node <记忆库>/scripts/query.mjs <关键词>` 扫 `events/` + `projects/` + `digest/`，按命中度返回 top 5、文件路径与命中行摘录。纯 Node、不依赖 ripgrep、只读零 token；hub 里对应命令是 `/team/history`。

**冷导入**：`node <记忆库>/scripts/import-sessions.mjs --dry-run` 先看清单，确认后全量。它从本机 OpenCode 拉取历史会话，用模型提炼成 L1 卡片，幂等、可重复跑。

**看账**：记忆库就是普通 Markdown 仓库，用 Obsidian「打开文件夹作为库」即可按项目和时间浏览。

**GUI 记忆面板**：Desktop 侧边栏 **+** →「记忆面板」（与 Team 面板并列），一屏看完五块：今日流水（当天每单一行 + 成/败/存疑计数）、项目活页（open 遗留 / 坑与注意 / 最近事件，点开看全文）、拍板待办（`inbox/drafts/` 草稿，**同意入库** = 移入 `decisions/` 并 commit，面板唯一写操作）、搜索（同 `query.mjs` 口径的 top 5）、存疑区（`state: unverified` 与 dispatch 未核验卡，排除 import）。数据由插件后端直读 `options.memory.dir`，**不进入任何会话上下文**；只在页签打开时读一次，之后点「刷新」才更新，没有定时器、可见性触发或任何自动刷新。记忆库未建或路径无效时给出初始化引导，不白屏。

![记忆面板：今日流水与成/败/存疑计数](docs/memory-panel.png)

**隐私红线**：`inbox/` 保存回执与对话原文，可能含业务细节。**远程库必须是 private**；`pre-commit` 密钥扫描只兜常见模式，不能替代人工检查。密码、token、API key、客户隐私一律不入库。

## 单一事实来源：team/registry.json

项目归属、能力清单、注意事项全部登记在 `team/registry.json`，由 team-registry 插件自动注入每个会话上下文。团队头的路由、orchestrator 的归属检查、GUI 面板的展示都以它为准。**变更只走 `team_registry` 工具，不手改文件。**

## /team 命令组

| 命令 | 用途 |
| --- | --- |
| `/team/add-project <路径>` | 接入新项目：生成子项目四件套、按需配 MCP（pin 版本）、git init、登记注册表、跑隔离探测验收 |
| `/team/remove-project <名>` | 移除登记（目录默认保留） |
| `/team/manage <项目>` | 调整子项目的 skill / MCP（新增 MCP 必须 pin 具体版本号） |
| `/team/new <团队名> <项目...>` | 新建 team 模式，`/agent team/<名>` 切换 |
| `/team/status` | 全团队体检 |
| `/team/verify` | 验收：服务健康 → MCP 连接 → 隔离探测，汇总通过/失败表格 |
| `/team/history <关键词...>` | 查团队记忆：top 5 + 路径 + 命中摘录，只读、零 token、不派 worker |
| `/team/model <项目或团队> <provider/model>` | 设置/清除派发默认模型 |

## 日常使用

对 orchestrator 说人话即可，不用关心哪个团队接：

- 「后端加 xx 接口，前端调用它」→ 拆单、派发、中转、汇总全自动
- 「学到哪了 / 接口什么样」→ 转成查询任务单，团队头只凭 README / git log 作答，不派 worker 读代码
- 「上次那个分页怎么做的 / 之前为什么失败」→ 走 `/team/history` 查记忆库，不重新翻会话
- 大任务完成后的汇报固定为四项：**做了什么 / 文件清单 / 如何验证 / 遗留问题**
- 派发优先走插件工具 `team.dispatch`（进程内开 session、可并发、直接拿结构化结果）；CLI `node bin/team-dispatch.mjs` 兜底（Windows 原生，不依赖 bash）；日志与 `status.json` 在系统临时目录，续聊用 `sessionID` / `--resume`

## 目录结构

```
├── AGENTS.md                  # hub 总管的行为规则（红线、派发格式、记忆读写纪律）
├── INSTALL.md                 # 新电脑部署指南（含记忆库初始化）
├── TEST_PLAN.md               # 隔离与协作链路的完整验收记录
├── bin/team-dispatch.mjs      # 跨平台派发器（模型解析 / status.json / --resume）
├── bin/team-init-memory.mjs   # 一条命令生成团队记忆库（骨架 + 脚本 + 钩子）
├── bin/team-dispatch          # 旧版 bash 派发器（仅 Unix 保留）
├── .opencode/
│   ├── agents/orchestrator.md # hub 总管 agent 定义（权限基线；路由只认注册表注入）
│   ├── agents/team/           # 团队头 agents —— 本机实例，不入库，用 /team/new 生成
│   ├── commands/team/         # /team 命令组
│   └── skills/team-ops/       # 团队操作手册（铁律 + 操作清单）
├── plugins/team-kit/          # Desktop GUI（Team 面板 + 记忆面板）+ team_registry / team.dispatch 插件
└── team/
    ├── registry.example.json  # 空注册表模板；实际 registry.json 是本机实例，不入库
    ├── templates/             # 子项目四件套模板 + team-agent 模板
    └── templates/memory/      # 记忆库模板：骨架 README / .gitignore / 全套脚本 / 活页模板
```

## 历史踩坑沉淀（铁律，详见 team-ops 手册）

- 子项目必须在 hub **同级或独立目录**，放进 hub 子目录会因配置向上合并而隔离失效
- MCP 版本一律 **pin 具体版本号**，`@latest` 漂移会导致连接失败（exit 255）
- 长任务包写临时 md 文件用 `--file` 附件派发，内嵌长 prompt 会被 shell 扫描器拒绝
- 进程清理只按记录的 PID 精确停止，严禁按名称批量杀
- 配置变更后必跑 `opencode mcp list` + 隔离探测，不凭感觉认为生效
- 记忆库的 `events/`、`inbox/` 只由脚本写，任何会话不手改卡片

## 前置要求

- OpenCode（`npm install -g opencode`）
- Node.js ≥ 20（派发器与记忆库脚本都用它；Windows 不需要 WSL / Git Bash）
- Git
- 模型 provider 账号（`/models` 登录，或配置 `{env:XXX_API_KEY}`）

## License

MIT
