# OpenCode Team Kit — 安装到新电脑指南

把多 agent 团队协作能力带到任意一台新电脑：装好本仓库后，你指定的几个项目就能像一个团队一样干活（orchestrator 编排 + 各项目 worker 隔离执行）。

## 前置要求（每台电脑一次）

1. **OpenCode**：`npm install -g opencode`（或参考 opencode.ai 官方安装方式）
2. **Node.js ≥ 20**（子项目 MCP server 用 npx 启动）
3. **Git**（本 kit 与各项目都需要）
4. **模型登录**：在 manager 目录打开 `opencode`，用 `/models` 选择 provider 并登录；或给本 kit 的 `.opencode/opencode.json` 与各项目配置改用 `{env:XXX_API_KEY}` 环境变量

## 安装步骤

```bash
git clone <本仓库地址> D:\code\my-team-hub
cd D:\code\my-team-hub
opencode
```

启动后 OpenCode 会自动加载：orchestrator agent（默认）、`/team` 命令组、team-ops 操作手册、team-registry 插件（注册表工具 + 上下文注入）。

## 克隆后初始化清单（每台新电脑必做）

本仓库只含 **kit 骨架**；注册表和团队头 agent 是各机器的实例数据，**不入库**，clone 后从零建档：

1. **选模型**：本 kit **不预设任何模型**（模型默认值属于机器本地层，放你的全局配置 `~/.config/opencode/opencode.json`）。首次启动用 `/models` 登录你的 provider 并选定默认模型，否则会话起不来
2. **恢复空注册表**：`copy team\registry.example.json team\registry.json`（GUI Team 面板和 team_registry 工具都以该文件存在为前提）
3. **接入项目**：对 orchestrator 逐个执行 `/team/add-project <路径>`（见下节，会自动生成子项目四件套并登记）
4. **重建团队头**：`/team/new <团队名> <项目名...>`，每个团队一条；团队头 agent（`.opencode/agents/team/<名>.md`）由模板生成，属实例数据
5. **验收**：`/team/verify` 全绿即就绪

> 原 `fullstack` / `learning` 两个团队头与 demo 项目是作者本机的实例，**不在仓库里**；想跑示例项目可自行 add-project 同名项目。

## 接入你的项目

对 orchestrator 逐个执行（每个项目一条）：

```
/team/add-project D:\code\work\projectA
/team/add-project D:\code\work\projectB
```

它会自动完成：从 `team/templates/` 生成子项目四件套（AGENTS.md / opencode.json / worker agent / 约定 skill）、按需配置 MCP（pin 版本）、git init（若无）、登记 `team/registry.json`、跑隔离探测验收。

> demo-backend / demo-frontend / pi-study 是作者本机的示例项目，**不在仓库里**；你按上一条接入自己的项目即可，各自独立、互不影响。

## 日常使用

- 直接对 orchestrator 说需求："后端加 xx 接口，前端调用它"——orchestrator 只负责指路和转办；任务落在 fullstack 团队头手上后，拆分、派发、中转、汇总全自动
- 查询类问题（"学到哪了 / 接口什么样"）同样告诉 orchestrator，它会转成查询任务单交给对应团队头，不自己翻子项目
- 管理命令：`/team/status`（体检）、`/team/manage`（改子项目 skill/MCP）、`/team/new`（新建 team 模式）、`/team/verify`（验收）
- 切换 team：`/agent team/fullstack`（切回 `/agent orchestrator`）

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
cd D:\code\my-team-hub && git pull
```

OpenCode 会热加载配置变化；若插件逻辑有变，重启一次 `opencode service restart` 即可。

## Windows 派发器（v1.1）

- 派发统一用 `node bin/team-dispatch.mjs <项目|团队> <任务文件>`，不再依赖 bash / setsid / python3；Windows、macOS、Linux 通用（Node ≥ 20）。
- 旧版 `bin/team-dispatch`（bash）只保留给 Unix；Windows 上不要调用它，也不要用 WSL 绕。
- 已生成的团队头 agent 不会自动更新：重新跑 `/team/new <团队> <项目...>`，或手动在 `.opencode/agents/team/<名>.md` frontmatter 加 `model: <provider/model>`，并删掉 `{{TEAM_MODEL_LINE}}` 占位行。
- 新版派发默认不归档会话，GUI 会话列表可见；需要隐藏时给派发器加 `--archived`。
- 冒烟（不跑模型、不产生费用）：`node bin/team-dispatch.mjs <项目> <任务文件> --dry-run`；派团队头加 `--hub`。
- 状态与日志默认在系统临时目录的 `opencode/dispatch/`，`status.json` 含 pid / sessionID / exitCode / 日志路径。
## 版本路线

- **v1（当前）**：Git 模板仓库形态，零 npm 发布成本
- **v2（可选）**：server 插件发布为 npm 包（`"plugins": ["opencode-team-kit"]`），支持 `opencode plugin update` 统一升级
- **v3（已实装，v1.0）**：GUI part 已随包提供。激活方法：在**全局** `~/.config/opencode/opencode.json(c)` 加一行（Desktop 的 GUI 只从全局配置加载）：

  ```jsonc
  "plugins": [
    {
      "package": "<本仓库绝对路径>/plugins/team-kit",
      "options": { "hub": "<本仓库绝对路径>" }
    }
  ]
  ```

  然后重启 OpenCode Desktop 打开本 hub 项目：侧边栏 **+** 菜单 → "Team 面板"（项目卡片、各项目 MCP/skill 状态、最近派发会话），输入框上方有 "Team · N 项目" 药丸。插件内置 hub 守卫：只在存在 `team/registry.json` 的目录激活，全局加载不会污染其他项目；`options.hub` 让 Team 面板的 RPC 在其他项目窗口里也能读到 hub 注册表（不配则该窗口面板 RPC 400、显示空白）。首次构建 GUI bundle：`cd plugins/team-kit && npm install && npx vite build`（本仓库已含构建产物 dist/，克隆即用）。

