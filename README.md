# my-team-hub — OpenCode 多 Agent 团队协作 Kit

把一台电脑上的多个代码项目，组织成一支**有编制、有纪律的 AI 开发团队**：一个 hub 总管窗口统一入口，各项目自带独立的 agent / skill / MCP 配置，任务派发、结果中转、状态汇总全自动。全部基于 **OpenCode 原生机制**（agents / commands / plugins / permissions / `opencode run`），只加了一个跨平台派发脚本。

```bash
git clone git@github.com:aisuannai/my-team-hub.git D:\code\my-team-hub
cd D:\code\my-team-hub
opencode
```

> 详细安装步骤（前置要求、模型登录、GUI 面板激活、升级方式）见 [INSTALL.md](INSTALL.md)。

---

## 架构：星型，三班倒

```
你（只开这一个窗口）
 │
 ▼
orchestrator（hub 总管，mode: primary）—— 平台不是厨房
 │   只做三件事：指路 / 派单 / 查询转办；不读任何子项目文件
 │
 ├──► team/fullstack（团队头）── 管理 demo-backend、demo-frontend
 │        │   可读项目 README / 目录结构 / git log 直答进度
 │        ▼
 │     worker（一次性子会话）── 只在本项目干活，互不可见
 │
 └──► team/learning（团队头）── 管理 pi-study
          ▼
       worker
```

三份隔离保证（均经实测，见 [TEST_PLAN.md](TEST_PLAN.md)）：

1. **配置隔离**：每个项目只加载自己的 skill / MCP / agent / AGENTS.md。同名 agent ID（都叫 `worker`）在各项目内容不同，Location 级配置加载保证互不串扰；全局层的多余 MCP / skill 用「同名重声明 + disabled / permissions deny」在项目级裁剪。
2. **上下文隔离**：worker 会话一次性、互相不可见（默认在 GUI 会话列表可见，便于盯进度）；hub 总管从头到尾不读子项目代码，协作产物经团队头中转，主会话拿到的永远是摘要级信息。
3. **权限分级**：orchestrator 只允许 `team.dispatch` 插件工具、`opencode run / api` 与 `node bin/team-dispatch.mjs`，禁 `git push`、禁 subagent；高危操作（删文件、git push、装依赖、子任务 ≥3）必须先经用户确认。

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

## 日常使用

对 orchestrator 说人话即可，不用关心哪个团队接：

- 「后端加 xx 接口，前端调用它」→ 拆单、派发、中转、汇总全自动
- 「学到哪了 / 接口什么样」→ 转成查询任务单，团队头只凭 README / git log 作答，不派 worker 读代码
- 大任务完成后的汇报固定为四项：**做了什么 / 文件清单 / 如何验证 / 遗留问题**
- 派发优先走插件工具 `team.dispatch`（进程内开 session、可并发、直接拿结构化结果）；CLI `node bin/team-dispatch.mjs` 兜底（Windows 原生，不依赖 bash）；日志与 `status.json` 在系统临时目录，续聊用 `sessionID` / `--resume`

## 目录结构

```
├── AGENTS.md                  # hub 总管的行为规则（红线、派发格式；团队清单只认注册表注入）
├── INSTALL.md                 # 新电脑部署指南
├── TEST_PLAN.md               # 隔离与协作链路的完整验收记录
├── bin/team-dispatch.mjs       # 跨平台派发器（模型解析 / status.json / --resume）
├── bin/team-dispatch           # 旧版 bash 派发器（仅 Unix 保留）
├── .opencode/
│   ├── agents/orchestrator.md # hub 总管 agent 定义（权限基线；路由只认注册表注入）
│   ├── agents/team/           # 团队头 agents —— 本机实例，不入库，用 /team/new 生成
│   ├── commands/team/         # /team 命令组
│   ├── plugins/               # team-registry 注册表插件（注入 + 工具）
│   └── skills/team-ops/       # 团队操作手册（铁律 + 操作清单）
├── plugins/team-kit/          # Desktop GUI Team 面板（含构建产物 dist/，克隆即用）
└── team/
    ├── registry.example.json  # 空注册表模板；实际 registry.json 是本机实例，不入库
    └── templates/             # 子项目四件套模板（AGENTS.md / opencode.json / worker.md / SKILL.md）+ team-agent 模板
```

## 历史踩坑沉淀（铁律，详见 team-ops 手册）

- 子项目必须在 hub **同级或独立目录**，放进 hub 子目录会因配置向上合并而隔离失效
- MCP 版本一律 **pin 具体版本号**，`@latest` 漂移会导致连接失败（exit 255）
- 长任务包写临时 md 文件用 `--file` 附件派发，内嵌长 prompt 会被 shell 扫描器拒绝
- 进程清理只按记录的 PID 精确停止，严禁按名称批量杀
- 配置变更后必跑 `opencode mcp list` + 隔离探测，不凭感觉认为生效

## 前置要求

- OpenCode（`npm install -g opencode`）
- Node.js ≥ 20（派发器 `bin/team-dispatch.mjs` 也用它；Windows 不需要 WSL / Git Bash）
- Git
- 模型 provider 账号（`/models` 登录，或配置 `{env:XXX_API_KEY}`）

## License

MIT
