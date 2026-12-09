# my-team-hub — OpenCode 多 Agent 团队协作 Kit

## Overview

my-team-hub turns several unrelated code repositories on one machine into a coordinated AI development team, built entirely on OpenCode's native agents, commands, plugins, permissions and `opencode run`. One orchestrator window routes work to per-project team leads, which spawn disposable workers; configuration, context and permissions stay isolated per project. MIT licensed, no npm package required — clone the repo and run.

把一台电脑上的多个代码项目，组织成一支**有编制、有纪律的 AI 开发团队**：一个 hub 总管窗口统一入口，各项目自带独立的 agent / skill / MCP 配置，任务派发、结果中转、状态汇总全自动。全部基于 **OpenCode 原生机制**，只加了一个跨平台派发脚本。本 kit 不内置记忆层，历史沉淀可交给 OpenViking 等外部工具。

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

my-team-hub 把这三件事分别用「星型派发 + 三层隔离」「每项目独立配置」解决，全部落在 OpenCode 原生机制上，不引入另一套平台。

## 它解决什么问题

| 你的处境 | 没有它 | 有了它 |
| --- | --- | --- |
| 项目多、agent 会话乱 | 一个窗口里什么都干，上下文爆炸 | 一个 hub 入口，按项目/团队派发，主会话只见摘要 |
| 任务派出去没回音 | 靠翻会话历史猜 | `status.json` + 回执，做完有记录 |
| 经验留不下来 | 换会话就忘，重复问、重复踩坑 | 交给外部记忆工具（如 OpenViking）按需检索 |
| 配置互相串 | 全局 MCP / skill 到处生效 | 项目级配置加载，同名 agent 也互不串扰 |
| 换电脑重来 | 手工复制一堆配置 | 照 INSTALL 走，一条命令重建注册表 |
| 被模型绑死 | 默认模型写死在某处 | 模型不预设，按项目/团队分别解析 |

## 快速上手（两种起点）

**方式 A：装成插件（推荐，任意目录都能成 hub）**

```bash
opencode plugin add opencode-team-kit
```

打开任意目录，执行 `/team/setup`，然后 `/team/add-project <路径>` 接入项目。

> 包尚未发布时，`opencode plugin add` 会找不到；先在 `plugins/team-kit` 执行 `npm publish`，或先用方式 B。

**方式 B：克隆本仓库当 hub**

```bash
git clone <本仓库地址> <你的目录>
cd <你的目录>
opencode
```

首次用 `/models` 登录 provider，然后按 `/team/add-project` → `/team/new` → `/team/verify` 建档。完整步骤见 [INSTALL.md](INSTALL.md)。

## 架构：星型派发 + 项目隔离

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
```

三份隔离保证（均经实测，见 [TEST_PLAN.md](TEST_PLAN.md)）：

1. **配置隔离**：每个项目只加载自己的 skill / MCP / agent / AGENTS.md。同名 agent ID（都叫 `worker`）在各项目内容不同，Location 级配置加载保证互不串扰；全局层的多余 MCP / skill 用「同名重声明 + disabled / permissions deny」在项目级裁剪。
2. **上下文隔离**：worker 会话一次性、互相不可见（默认在 GUI 会话列表可见，便于盯进度）；hub 总管从头到尾不读子项目代码，协作产物经团队头中转，主会话拿到的永远是摘要级信息。
3. **权限分级**：orchestrator 只允许 `team.dispatch` 插件工具、`opencode run / api`、`node bin/team-dispatch.mjs`，禁 `git push`、禁 subagent；高危操作（删文件、git push、装依赖、子任务 ≥3）必须先经用户确认。

## 记忆与检索（可选，外部）

本 kit **不内置记忆层**：派发不会自动落账，会话上下文也不会注入历史卡片，派发与直聊都不依赖任何记忆库。

历史沉淀建议交给外部工具，例如：

- **OpenViking** 等带知识库 / 召回能力的工具，负责存档与按需检索；
- 或自己维护一份 Markdown 仓库，用普通搜索工具查。

旧的 `my-team-memory` 目录（如果存在）仅作归档保留，脚本与钩子已从本仓库移除，不再自动写入。

## 单一事实来源：team/registry.json

项目归属、能力清单、注意事项全部登记在 `team/registry.json`，由 team-registry 插件自动注入每个会话上下文。团队头的路由、orchestrator 的归属检查、GUI 面板的展示都以它为准。**变更只走 `team_registry` 工具，不手改文件。**

## /team 命令组

| 命令 | 用途 |
| --- | --- |
| `/team/setup` | 把当前目录初始化成 hub（插件安装时用；GUI 面板同款按钮） |
| `/team-panel` / `Ctrl+X T` | 打开 TUI 的总览面板（当前目录 / 项目 / 用量 / 最近派发） |
| `/team/add-project <路径>` | 接入新项目：生成子项目四件套、按需配 MCP（pin 版本）、git init、登记注册表、跑隔离探测验收 |
| `/team/remove-project <名>` | 移除登记（目录默认保留） |
| `/team/manage <项目>` | 调整子项目的 skill / MCP（新增 MCP 必须 pin 具体版本号） |
| `/team/new <团队名> <项目...>` | 新建 team 模式，`/agent team/<名>` 切换 |
| `/team/status` | 全团队体检 |
| `/team/verify` | 验收：服务健康 → MCP 连接 → 隔离探测，汇总通过/失败表格 |
| `/team/model <项目或团队> <provider/model>` | 设置/清除派发默认模型 |

## 日常使用

对 orchestrator 说人话即可，不用关心哪个团队接：

- 「后端加 xx 接口，前端调用它」→ 拆单、派发、中转、汇总全自动
- 「学到哪了 / 接口什么样」→ 转成查询任务单，团队头只凭 README / git log 作答，不派 worker 读代码
- 大任务完成后的汇报固定为四项：**做了什么 / 文件清单 / 如何验证 / 遗留问题**
- 派发默认走插件 `team.dispatch`：长任务用 `wait:false`，完成后回执自动作为合成消息回到当前会话；同项目/同团队自动排队，默认并发 2。
- CLI `node bin/team-dispatch.mjs` 是兜底：`--dry-run`、插件不可用、或需要 detached 进程在 hub 重启后继续跑时使用。
- 两者共用同一套模型解析：项目优先用 registry（hub/GUI 选定），未选定才回落项目 `.opencode` 默认值；团队「`teams.model` > hub 配置」；解析不到直接报错。
- 运行记录在 `team/dispatch-out/runs.jsonl`（本机数据，不入库），`node bin/team-status.mjs` 可查。

## 目录结构

```
├── AGENTS.md                  # hub 总管的行为规则（红线、派发格式、团队路由）
├── INSTALL.md                 # 新电脑部署指南
├── TEST_PLAN.md               # 隔离与协作链路的完整验收记录
├── bin/team-dispatch.mjs      # 跨平台派发器（模型解析 / status.json / --resume）
├── bin/team-status.mjs        # 只读：派发运行记录汇总
├── bin/team-dispatch          # 旧版 bash 派发器（仅 Unix 保留）
├── .opencode/
│   ├── agents/orchestrator.md # hub 总管 agent 定义（权限基线；路由只认注册表注入）
│   ├── agents/team/           # 团队头 agents —— 本机实例，不入库，用 /team/new 生成
│   ├── commands/team/         # /team 命令组
│   └── skills/team-ops/       # 团队操作手册（铁律 + 操作清单）
├── plugins/team-kit/          # Desktop GUI（Team 面板）+ team_registry / team.dispatch 插件
│   ├── src/index.ts           # 插件入口：工具 / 上下文注入 / RPC / /team/setup
│   ├── src/setup.mjs          # 任意目录 → hub 的文件落地逻辑（纯 Node）
│   ├── src/model.mjs          # CLI 与插件共用的模型解析
│   ├── src/runs.mjs           # 运行记录读写
│   ├── templates/hub/         # 插件安装后 /team/setup 写出的骨架（由脚本同步）
│   └── scripts/sync-templates.mjs
└── team/
    ├── registry.example.json  # 空注册表模板；实际 registry.json 是本机实例，不入库
    └── templates/             # 子项目四件套模板 + team-agent 模板
```

## 历史踩坑沉淀（铁律，详见 team-ops 手册）

- 子项目必须在 hub **同级或独立目录**，放进 hub 子目录会因配置向上合并而隔离失效
- MCP 版本一律 **pin 具体版本号**，`@latest` 漂移会导致连接失败（exit 255）
- 长任务包写临时 md 文件用 `--file` 附件派发，内嵌长 prompt 会被 shell 扫描器拒绝
- 进程清理只按记录的 PID 精确停止，严禁按名称批量杀
- 配置变更后必跑 `opencode mcp list` + 隔离探测，不凭感觉认为生效

## 前置要求

- OpenCode（`npm install -g opencode`）
- Node.js ≥ 20（派发器依赖它；Windows 不需要 WSL / Git Bash）
- Git
- 模型 provider 账号（`/models` 登录，或配置 `{env:XXX_API_KEY}`）

## License

MIT
