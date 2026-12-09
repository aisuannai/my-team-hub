# OpenCode Team Kit — 安装到新电脑指南

把多 agent 团队协作能力带到任意一台新电脑：装好本仓库后，你指定的几个项目就能像一个团队一样干活（orchestrator 编排 + 各项目 worker 隔离执行）。

## 前置要求（每台电脑一次）

1. **OpenCode**：`npm install -g opencode`（或参考 opencode.ai 官方安装方式）
2. **Node.js ≥ 20**（子项目 MCP server 与派发器依赖它）
3. **Git**（本 kit 与各项目都需要）
4. **模型登录**：在 hub 目录打开 `opencode`，用 `/models` 选择 provider 并登录；或给本 kit 的 `.opencode/opencode.json` 与各项目配置改用 `{env:XXX_API_KEY}` 环境变量

## 安装方式

### 方式 A：插件安装（推荐，任意目录可成 hub）

前提：`opencode-team-kit` 已发布到 npm（或你本地 `npm publish` 到自己的 registry）。

```bash
opencode plugin add opencode-team-kit
opencode plugin list          # 确认能看到 opencode-team-kit
```

> 如果全局配置里已经有指向本仓库 `plugins/team-kit` 的旧条目，先删掉它，避免同一插件加载两次。

然后打开**任意目录**，在 OpenCode 里执行：

```
/team/setup
```

它会把当前目录初始化成 hub（写入 orchestrator、`/team` 命令、team-ops 手册、registry 与子项目模板）。Desktop 的 Team 面板在非 hub 目录也会显示「把此目录设为 hub」按钮，效果相同。

> 也可以 `/team/setup <目录>` 从当前窗口初始化另一个同级目录。

> `opencode plugin add` 只接受 npm / Git 包名。插件包在 `plugins/team-kit/` 子目录里，发布时在该目录执行 `npm publish`；Git 直装需要把该目录作为独立仓库。

### 方式 B：克隆本仓库（当前开发形态）

```bash
git clone <本仓库地址> <你的目录>
cd <你的目录>
opencode
```

启动后 OpenCode 会自动加载：orchestrator agent（默认）、`/team` 命令组、team-ops 操作手册、team-kit 插件（注册表工具 + 上下文注入 + `team.dispatch`）。

## 克隆后初始化清单（方式 B 必做；方式 A 用 /team/setup 代替）

本仓库只含 **kit 骨架**；注册表与团队头 agent 都是各机器的实例数据，**不入库**，clone 后从零建档：

1. **选模型**：本 kit **不预设任何模型**（模型默认值属于机器本地层，放你的全局配置 `~/.config/opencode/opencode.json`）。首次启动用 `/models` 登录你的 provider 并选定默认模型，否则会话起不来
2. **恢复空注册表**：复制 `team/registry.example.json` 为 `team/registry.json`（GUI Team 面板和 team_registry 工具都以该文件存在为前提）
3. **接入项目**：对 orchestrator 逐个执行 `/team/add-project <路径>`（见下节，会自动生成子项目四件套并登记）
4. **重建团队头**：`/team/new <团队名> <项目名...>`，每个团队一条；团队头 agent（`.opencode/agents/team/<名>.md`）由模板生成，属实例数据
5. **验收**：`/team/verify` 全绿即就绪

> 方式 A 不需要手工复制骨架：`/team/setup` 会一次写完第 2 步与 orchestrator / 命令 / skill / 模板；团队头仍用 `/team/new` 生成。

## 接入你的项目

对 orchestrator 逐个执行（每个项目一条）：

```
/team/add-project <你的项目路径>/projectA
/team/add-project <你的项目路径>/projectB
```

它会自动完成：从 `team/templates/` 生成子项目四件套（AGENTS.md / opencode.json / worker agent / 约定 skill）、按需配置 MCP（pin 版本）、git init（若无）、登记 `team/registry.json`、跑隔离探测验收。

> demo-backend / demo-frontend / pi-study 是作者本机的示例项目，**不在仓库里**；你按上一条接入自己的项目即可，各自独立、互不影响。

## 用量面板（GUI）

Team 面板 →「用量」tab：

- OpenCode Go 的 **5 小时 / 本周 / 本月** 百分比、剩余、重置倒计时
- 本机 **今日 / 7 天 / 30 天**：会话、提问、token、缓存读、成本
- 停留在用量页时每分钟自动刷新

数据来源：`GET https://opencode.ai/zen/go/v1/usage`（Bearer opencode-go key，凭据经 `opencode auth export` 读取并缓存 5 分钟）+ `opencode stats --json`。其他 provider 只显示本机统计。

## TUI 面板

TUI 入口在插件包 `src/tui.tsx`，只读总览（当前目录、项目/团队、Go 用量、本机今日、最近派发）。

打开方式：

- 斜杠命令：`/team-panel`
- 快捷键：`Ctrl+X T`
- 命令面板：`Ctrl+P` 搜索 `Team`

npm 安装后如果 CLI 没有自动加载 TUI 入口，在 `~/.config/opencode/cli.json` 加：

```json
{ "plugins": ["opencode-team-kit"] }
```

本地开发（本仓库）用自动发现目录：`~/.config/opencode/plugins/team-kit/` 放 `tui.ts`（转发到本包 `src/tui.tsx`）和 `index.ts` 占位；详见 `plugins/team-kit/README.md`。

## 日常使用

- 直接对 orchestrator 说需求："后端加 xx 接口，前端调用它"——orchestrator 只负责指路和转办；任务落到对应团队头手上后，拆分、派发、中转、汇总全自动
- 查询类问题（"学到哪了 / 接口什么样"）同样告诉 orchestrator，它会转成查询任务单交给对应团队头，不自己翻子项目
- 管理命令：`/team/status`（体检）、`/team/manage`（改子项目 skill/MCP）、`/team/new`（新建 team 模式）、`/team/verify`（验收）、`/team/model`（设派发模型）
- 切换 team：`/agent team/<名>`（切回 `/agent orchestrator`）

## 新建 team 模式

```
/team/new <team名> <项目名...>
```

生成嵌套 agent（`.opencode/agents/team/<名>.md`）并登记 `teams.<名>`，用 `/agent team/<名>` 切换。

## 本机特有的配置（clone 不携带）

- 模型 API key（建议环境变量）
- `~/.config/opencode/` 下的个人全局配置（全局 agents/skills/主题等）
- 各项目自己的代码仓库（正常各自 git clone）
- `team/registry.json` 与 `.opencode/agents/team/*.md`（实例数据，见上文初始化清单）

## 升级本 kit

```bash
cd <你的目录> && git pull
```

OpenCode 会热加载配置变化；若插件逻辑有变，重启一次 `opencode service restart` 即可。

## Windows 派发器（v1.1）

- 派发优先用插件工具 `team.dispatch`（长任务 `wait:false`，完成后回执自动回到会话）；插件不可用、需要 `--dry-run`、或需要进程重启后仍存活时，用 `node bin/team-dispatch.mjs` 兜底。两者共用同一套模型解析。
- 旧版 `bin/team-dispatch`（bash）只保留给 Unix；Windows 上不要调用它，也不要用 WSL 绕。
- 已生成的团队头 agent 不会自动更新：重新跑 `/team/new <团队> <项目...>`，或手动在 `.opencode/agents/team/<名>.md` frontmatter 加 `model: <provider/model>`，并删掉 `{{TEAM_MODEL_LINE}}` 占位行。
- 新版派发默认不归档会话，GUI 会话列表可见；需要隐藏时给派发器加 `--archived`。
- 冒烟（不跑模型、不产生费用）：`node bin/team-dispatch.mjs <项目> <任务文件> --dry-run`；派团队头加 `--hub`。
- 状态与日志默认在系统临时目录的 `opencode/dispatch/`，`status.json` 含 pid / sessionID / exitCode / 日志路径。

## 版本路线

- **v1**：Git 模板仓库形态，零 npm 发布成本
- **v2（已实装，v1.1）**：server 插件发布为 npm 包，`opencode plugin add opencode-team-kit` 安装；任意目录 `/team/setup` 即成 hub，支持 `opencode plugin update` 统一升级
- **v3**：GUI part 随包提供。`opencode plugin add` 会把包装进**全局** `~/.config/opencode/opencode.json(c)`（Desktop 的 GUI 只从全局配置加载）。如果是手动配置，长这样：

  ```jsonc
  "plugins": [
    {
      "package": "opencode-team-kit",
      // 可选：让其他项目窗口的 Team 面板读取这个 hub
      // "options": { "hub": "<hub 绝对路径>" }
    }
  ]
  ```

  重启 OpenCode Desktop：侧边栏 **+** 菜单 → "Team 面板"（项目卡片、各项目 MCP/skill 状态、最近派发会话），输入框上方有 "Team · N 项目" 药丸。非 hub 目录的面板会显示「把此目录设为 hub」；`options.hub` 让其他项目窗口也能读到指定 hub 的注册表。首次构建 GUI bundle：`cd plugins/team-kit && npm install && npx vite build`（本仓库已含构建产物 dist/，克隆即用）。
