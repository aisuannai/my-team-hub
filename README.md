# opencode-team-kit

OpenCode 多 agent 团队协作 Kit：把一台电脑上的多个代码仓库组织成一支有编制、有纪律的 AI 开发团队。一个 hub 入口（orchestrator）负责指路、派单、查询转办与状态汇总；各项目用自己的 `.opencode` 配置隔离执行，任务派发、结果中转、状态汇总走 OpenCode 原生机制。

插件安装后，**任意目录**都能通过 `/team/setup` 初始化成 hub，不再需要克隆模板仓库——插件安装位置与 hub 目录是两份东西，互不写入。

本仓库就是这个插件包（`opencode-team-kit`）：`package.json` 在根，`src/` 是插件源码，`dist/gui-experimental.cjs` 是 Desktop 面板产物，`templates/hub/` 是 `/team/setup` 写出的骨架，也是模板的唯一来源。

```bash
opencode plugin add opencode-team-kit   # 已发布到 npm 时
```

> 离线安装、升级与前置条件见 [INSTALL.md](INSTALL.md)。

---

## 为什么做这个

同时维护几个项目时，真正的麻烦通常不是「AI 不会写代码」，而是三件事：

1. **单子有去无回**：派出去的任务做没做、改了什么、为什么失败，散落在不同会话里，找不回来。
2. **经验随会话蒸发**：上周怎么做的分页、上次那个坑怎么绕的，换个会话就归零，只能重新花 token 问一遍。
3. **多项目互相污染**：所有项目挤在一个会话里，上下文越来越重，配置、MCP、skill 互相串；一个项目的问题能带偏另一个项目。

本 kit 把这三件事分别用「星型派发 + 三层隔离」「每项目独立配置」解决，全部落在 OpenCode 原生机制上，不引入另一套平台。

## 它解决什么问题

| 你的处境 | 没有它 | 有了它 |
| --- | --- | --- |
| 项目多、agent 会话乱 | 一个窗口里什么都干，上下文爆炸 | 一个 hub 入口，按项目/团队派发，主会话只见摘要 |
| 任务派出去没回音 | 靠翻会话历史猜 | `status.json` + 回执，做完有记录 |
| 经验留不下来 | 换会话就忘，重复问、重复踩坑 | 交给外部记忆工具（如 OpenViking）按需检索 |
| 配置互相串 | 全局 MCP / skill 到处生效 | 项目级配置加载，同名 agent 也互不串扰 |
| 换电脑重来 | 手工复制一堆配置 | 装插件 + `/team/setup`，一条命令重建 hub |
| 被模型绑死 | 默认模型写死在某处 | 模型不预设，按项目/团队分别解析 |

## 安装

三种形态，产物相同，区别只是插件从哪里加载：

**A. npm（已发布时最省事）**

```bash
opencode plugin add opencode-team-kit
opencode plugin list
```

**B. 离线目录（无网络 / 内网机器）**

把本仓库（或用 `npm pack` 打出的包解压后）放到任意固定目录，例如 `D:/tools/opencode-team-kit`，然后在全局配置 `~/.config/opencode/opencode.json(c)` 里加：

```jsonc
"plugins": [
  { "package": "D:/tools/opencode-team-kit" }   // 建议固定路径
]
```

插件不需要 `node_modules`：`@opencode/plugin`、`effect`、`solid-js` 由 OpenCode 运行时提供。

**C. 开发态（改本仓库源码）**

```bash
npm install
npm run install:local        # 同步到 ../opencode-team-kit，再重启 OpenCode
```

`install:local` 把 `src/ dist/ templates/ package.json README.md` 复制到安装目录，默认是仓库的同级目录，可用 `TEAM_KIT_INSTALL_DIR` 覆盖。

装完重启 OpenCode。插件是全局的，但只在满足下面任一条件的目录激活团队能力：

- 目录里有 `team/registry.json`（已经是 hub）
- 全局配置里用 `options.hub` 指定了某个 hub（其他窗口读同一个 hub）

## 把任意目录变成 hub

在 OpenCode 里打开目标目录，执行：

```
/team/setup
```

它会在当前目录写入：

```
AGENTS.md                     # hub 总管规则（已存在则不覆盖）
.opencode/opencode.json       # default_agent: orchestrator
.opencode/agents/orchestrator.md
.opencode/commands/team/*.md  # /team/add-project、/team/new、/team/status ...
.opencode/skills/team-ops/SKILL.md
.opencode/team-kit.json       # 记录本机 kit 安装位置（bin 脚本用，已 gitignore）
team/registry.json            # 团队与项目注册表
team/templates/*              # 子项目四件套模板
bin/team-dispatch.mjs         # CLI 派发兜底
bin/team-status.mjs
bin/kit-root.mjs
```

之后按提示：

```
/team/add-project <你的项目路径>
/team/new <团队名> <项目...>
/team/verify
```

> 子项目必须放在 hub 的**同级或独立目录**。放进 hub 子目录会因 OpenCode 配置向上合并导致隔离失效，`/team/setup` 也会拒绝在已有 hub 的子目录里再建 hub。

## 架构：星型派发 + 项目隔离

```
你（只开这一个窗口）
 │
 ▼
orchestrator（hub 总管，mode: primary）—— 平台不是厨房
 │   只做四件事：指路 / 派单 / 查询转办 / 状态汇总；不读任何子项目文件
 │
 ├──► team/<团队>（团队头）── 管理若干项目
 │        │   可读项目 README / 目录结构 / git log 直答进度
 │        ▼
 │     worker（一次性子会话）── 只在本项目干活，互不可见
```

三份隔离保证（均经实测，见 [TEST_PLAN.md](TEST_PLAN.md)）：

1. **配置隔离**：每个项目只加载自己的 skill / MCP / agent / AGENTS.md。同名 agent ID（都叫 `worker`）在各项目内容不同，Location 级配置加载保证互不串扰；全局层的多余 MCP / skill 用「同名重声明 + disabled / permissions deny」在项目级裁剪。
2. **上下文隔离**：worker 会话一次性、互相不可见（默认在 GUI 会话列表可见，便于盯进度）；hub 总管从头到尾不读子项目代码，协作产物经团队头中转，主会话拿到的永远是摘要级信息。
3. **权限分级**：orchestrator 只允许 `team.dispatch` 插件工具、`opencode run / api`、`node bin/team-dispatch.mjs`，禁 `git push`、禁 subagent；高危操作（删文件、git push、装依赖、子任务 ≥3）必须先经用户确认。

## /team 命令组

| 命令 | 用途 |
| --- | --- |
| `/team/setup [目录]` | 把当前（或指定）目录初始化成 hub；GUI 面板有同款按钮 |
| `/team-panel` / `Ctrl+X T` | 打开 TUI 总览面板（当前目录 / 项目 / 用量 / 最近派发） |
| `/team/add-project <路径>` | 接入新项目：生成四件套、按需配 MCP（pin 版本）、git init、登记注册表、跑隔离探测 |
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
- 两者共用同一套模型解析：项目优先用 registry（hub/GUI 选定），未选定才回落项目 `.opencode` 默认值；团队「`teams.model` > hub 配置」；解析不到直接报错，不回落免费模型。
- 运行记录在 `team/dispatch-out/runs.jsonl`（本机数据，不入库），`node bin/team-status.mjs` 可查。

## Desktop GUI（Team 面板）

侧边栏 **+** → 「Team 面板」：

- 当前目录不是 hub 时显示「把此目录设为 hub」按钮（等价于 `/team/setup`）
- 当前目录是 hub 时显示项目卡片、团队、最近派发与工作流
- 「用量」tab：OpenCode Go 5 小时 / 本周 / 本月百分比、剩余与重置倒计时，以及本机今日 / 7 天 / 30 天统计

GUI 从 `package.json` 的 `exports["./gui-experimental"]` 加载预编译产物 `dist/gui-experimental.cjs`。

## TUI 面板

入口 `src/tui.tsx`，只读总览：当前目录、项目/团队、Go 用量、本机今日统计、最近派发。

打开方式（任选）：`/team-panel`、`Ctrl+X T`、命令面板 `Ctrl+P` 搜 `Team`。

加载方式：

- **npm 包**：`opencode plugin add opencode-team-kit` 后 CLI 读取包的 `./tui` 入口；若没出现，在 `~/.config/opencode/cli.json` 加 `{ "plugins": ["opencode-team-kit"] }`
- **本地开发**：在 `~/.config/opencode/plugins/team-kit/` 放 `tui.ts` 转发到本包，同目录再放一个 `index.ts` 占位

> 2.5.x 的 TUI 插件读取 `cli.json` 的 `plugins`（或 `opencode.json(c)` 里带 TUI 入口的包），旧的 `tui.json` `plugin` 字段不再作为主入口。

## 用量数据

均在本机读取：

- `GET https://opencode.ai/zen/go/v1/usage`（Bearer opencode-go key）→ `rolling` / `weekly` / `monthly` 的百分比、状态与 `resetsAt`
- `opencode stats --json --days 0|7|30` → 会话、提问、token、缓存读、成本

凭据通过 `opencode auth export` 读取（缓存 5 分钟），不回传、不打印。其他 provider 没有配额接口时只显示本机统计。

## 单一事实来源：team/registry.json

项目归属、能力清单、注意事项全部登记在 hub 的 `team/registry.json`，由插件自动注入每个会话上下文。团队头路由、orchestrator 的归属检查、GUI 面板展示都以它为准。**变更只走 `team_registry` 工具，不手改文件。**

## 子项目归属标记

`/team/add-project`（或 `team_registry action=add`）会在子项目写 `.opencode/team-hub.json`，内容是所属 hub 的绝对路径。插件靠它：

- 识别子项目属于哪个 hub（不依赖全局 `options.hub`）
- 阻止把已登记的子项目再 `/team/setup` 成新 hub

该文件是本机路径，已自动加入子项目的 `.opencode/.gitignore`。

## 目录结构

```
├── src/                     # 插件入口与共享模块
│   ├── index.ts             # 工具 / 上下文注入 / RPC / /team/setup / GUI 与 TUI 注册
│   ├── setup.mjs            # 任意目录 → hub 的文件落地逻辑（纯 Node）
│   ├── model.mjs            # CLI 与插件共用的模型解析
│   ├── runs.mjs             # 运行记录读写
│   ├── gui.tsx / tui.tsx    # Desktop 面板 / TUI 面板
│   └── usage.mjs            # 用量数据
├── dist/gui-experimental.cjs  # GUI 预编译产物（入库，改 gui.tsx 后必须重建）
├── templates/hub/           # /team/setup 写出的骨架（模板唯一来源，含子项目四件套）
├── scripts/install-local.mjs  # 同步到本机插件安装目录
├── *.selftest.mjs           # setup / 模型解析 / 错误摘要 / 运行记录自测
├── package.json / vite.config.ts / tsconfig.json
└── README.md / INSTALL.md / TEST_PLAN.md
```

## 开发

```bash
npm install
npm run build             # 构建 dist/gui-experimental.cjs
npm test                  # setup / 模型解析 / 错误摘要 / 运行记录自测
npm run install:local     # 同步到本机安装目录并重启 OpenCode
```

`templates/hub/` 是 hub 模板的唯一事实来源，直接在包内改；不再有「仓库根 → 包内」的同步步骤。

### GUI（Team 面板）构建

GUI 和插件主入口的加载方式不同：`./src/index.ts`、`./tui` 由 OpenCode 直接跑源码，**改完即生效（重启窗口）**；GUI 必须预编译成单文件 CJS。

构建规则全部来自 `vite.config.ts` 里的 `gui()`（`@opencode/plugin/gui/vite`）：

| 项 | 值 |
| --- | --- |
| 入口 | `src/gui.tsx`（SolidJS） |
| 输出 | `dist/gui-experimental.cjs`，cjs，单文件 |
| 动态 import | 全部内联，不允许第二个 chunk |
| 外部化 | `electron`、Node 内置模块、应用提供的模块（solid-js、`@opencode/plugin/*` 等） |
| 硬失败 | 引用应用未提供的 `effect/*`、`solid-js/*`、`@opencode/*` 子路径会直接报错 |
| `emptyOutDir` | `false`（不会清理 dist 里的其他文件） |

注意：

- 改 `src/gui.tsx` **必须重跑 `npm run build` 并提交 `dist/gui-experimental.cjs`**，否则面板仍是旧代码；只改 `src/index.ts` / `src/tui.tsx` 不需要构建。
- `build.outDir` 由 `gui()` 的 config 钩子决定，命令行 `--outDir` 不生效。
- 入口/输出名可用 `gui({ entry, outFile })` 覆盖。
- 验证方式：`npm run build` 后 `git diff --stat dist/` 应为空（当前源码与已提交产物同步；构建 1 秒内完成）。

## 发布

```bash
npm run build
npm pack --dry-run        # 确认 src/ dist/ templates/ 都在包里
npm publish
```

发布后用户在任意机器执行 `opencode plugin add opencode-team-kit` 即可；升级用 `opencode plugin update`。

离线分发不需要 npm：

```bash
npm run pack:offline      # -> dist-offline/opencode-team-kit-<版本>/
```

产出 `opencode-team-kit/`（已解压、可直接填进 `plugins[].package`）＋ `.tgz` ＋ `安装说明.txt` ＋ `SHA256SUMS.txt`，整个目录拷给目标机即可。该脚本会先校验 `dist/gui-experimental.cjs` 存在，改过 GUI 请先 `npm run build`。

## 历史踩坑沉淀（铁律，详见模板里的 team-ops 手册）

- 子项目必须在 hub **同级或独立目录**，放进 hub 子目录会因配置向上合并而隔离失效
- MCP 版本一律 **pin 具体版本号**，`@latest` 漂移会导致连接失败（exit 255）
- 长任务包写临时 md 文件用 `--file` 附件派发，内嵌长 prompt 会被 shell 扫描器拒绝
- 进程清理只按记录的 PID 精确停止，严禁按名称批量杀
- 配置变更后必跑 `opencode mcp list` + 隔离探测，不凭感觉认为生效

## 前置要求

- OpenCode ≥ 2.4.3
- Node.js ≥ 20（CLI 派发器依赖；Windows 不需要 WSL / Git Bash）
- Git
- 模型 provider 账号（`/models` 登录，或配置 `{env:XXX_API_KEY}`）
- 本 kit **不预设任何模型**，不内置记忆层

## License

MIT
