# OpenCode Team Kit — 安装指南

把多 agent 团队协作能力装到任意一台电脑：装好插件 → 把任意目录初始化成 hub → 接入你的项目。插件安装位置与 hub 目录互不写入，换电脑只需重装插件 + 重建 hub 实例数据。

## 前置要求（每台电脑一次）

1. **OpenCode ≥ 2.4.3**（`opencode --version` 确认）
2. **Node.js ≥ 20**（CLI 派发器依赖；Windows 不需要 WSL / Git Bash）
3. **Git**
4. **模型登录**：在任意目录打开 OpenCode，用 `/models` 登录 provider；或用 `{env:XXX_API_KEY}` 环境变量
5. 本 kit **不预设任何模型**，解析不到模型时派发会直接报错，不会回落免费模型

## 安装插件

### 方式 A：npm（已发布时最省事）

```bash
opencode plugin add opencode-team-kit
opencode plugin list          # 确认能看到 opencode-team-kit
```

### 方式 B：离线目录（内网 / 无 npm 环境）

1. 取包：在源码机器上执行 `npm run pack:offline`，得到 `dist-offline/opencode-team-kit-<版本>/`（含已解压的插件目录、`.tgz`、`安装说明.txt`、`SHA256SUMS.txt`）；也可只 `npm pack` 拿 `.tgz`
2. 把其中的 `opencode-team-kit/` 放到目标机固定目录，例如 `D:/tools/opencode-team-kit` 或 `/opt/opencode-team-kit`
3. 编辑全局配置 `~/.config/opencode/opencode.json(c)`：

```jsonc
{
  "plugins": [
    {
      "package": "/opt/opencode-team-kit"   // 绝对路径，用正斜杠；Windows 写 D:/tools/opencode-team-kit
      // 可选：让其他项目窗口的 Team 面板读取某个 hub
      // "options": { "hub": "<hub 绝对路径>" }
    }
  ]
}
```

> 插件不需要 `node_modules`：`@opencode/plugin`、`effect`、`solid-js` 由 OpenCode 运行时提供。
> 同一插件只能加载一次：如果全局配置里已有指向别处的旧条目，先删掉。

### 方式 C：开发态（改源码时）

```bash
npm install
npm run build              # 重建 GUI 产物（改了 src/gui.tsx 才需要）
npm run install:local      # 同步到 ../opencode-team-kit，可用 TEAM_KIT_INSTALL_DIR 覆盖
```

然后重启 OpenCode。安装目录的 `plugins[].package` 指向同步目标即可。

## 把目录初始化成 hub

打开目标目录（**不要**是某个已有 hub 的子目录），执行：

```
/team/setup
```

也可以 `/team/setup <目录>` 从当前窗口初始化另一个同级目录；Desktop 的 Team 面板在非 hub 目录会显示「把此目录设为 hub」按钮，效果相同。

它会写入 21 个文件：`AGENTS.md`、`.opencode/`（orchestrator、`/team` 命令组、team-ops 手册、opencode.json、team-kit.json）、`team/registry.json`、`team/templates/`、`bin/*.mjs`。已有文件不会被覆盖（`AGENTS.md` 与 `opencode.json` 保留原样，只给提示）。

## 初始化清单

1. **选模型**：`/models` 登录 provider，或在 registry / 项目配置里设 `model`
2. **接入项目**：逐个执行 `/team/add-project <项目路径>`（自动生成子项目四件套并登记）
3. **建团队头**：`/team/new <团队名> <项目...>`，每个团队一条
4. **验收**：`/team/verify` 全绿即就绪

## 升级

- **npm 安装**：`opencode plugin update opencode-team-kit`
- **离线目录**：用新版本覆盖安装目录（建议先删旧目录再解压）
- **开发态**：`git pull` → `npm run build`（如 GUI 有变）→ `npm run install:local`
- 升级后重启 OpenCode；hub 里的 `.opencode/team-kit.json` 记录的是安装路径，若安装目录变了需同步修改（或设 `TEAM_KIT_ROOT`）

## Desktop GUI（Team 面板）

安装插件后重启 Desktop：侧边栏 **+** → 「Team 面板」。

- 当前目录不是 hub：显示「把此目录设为 hub」
- 当前目录是 hub：项目卡片、团队、最近派发、工作流
- 「用量」tab：OpenCode Go 5 小时 / 本周 / 本月，以及本机今日 / 7 天 / 30 天统计；停留在用量页时每分钟刷新

数据来源：`GET https://opencode.ai/zen/go/v1/usage`（Bearer opencode-go key，经 `opencode auth export` 读取并缓存 5 分钟）+ `opencode stats --json`。

GUI 从 `package.json` 的 `exports["./gui-experimental"]` 加载 `dist/gui-experimental.cjs`，仓库里已含构建产物。

## TUI 面板

只读总览：当前目录、项目/团队、Go 用量、本机今日统计、最近派发。

打开方式：`/team-panel`、`Ctrl+X T`、命令面板 `Ctrl+P` 搜索 `Team`。

npm 安装后若 CLI 没自动加载 TUI 入口，在 `~/.config/opencode/cli.json` 加：

```json
{ "plugins": ["opencode-team-kit"] }
```

## 日常使用

- 直接对 orchestrator 说需求：「后端加 xx 接口，前端调用它」→ 指路、转办、拆分、派发、中转、汇总
- 查询类问题（「学到哪了 / 接口什么样」）同样交给 orchestrator，它会转成查询任务单给团队头
- 管理命令：`/team/status`、`/team/manage`、`/team/new`、`/team/verify`、`/team/model`
- 切换团队：`/agent team/<名>`（切回 `/agent orchestrator`）

## 派发与兜底

- 优先用插件工具 `team.dispatch`：长任务 `wait:false`，完成后回执自动回到会话；同项目/同团队自动排队，默认并发 2
- 兜底 CLI：`node bin/team-dispatch.mjs <项目> <任务文件>`（`--dry-run`、插件不可用、或需要 detached 存活时）
- 冒烟（不跑模型、不产生费用）：`node bin/team-dispatch.mjs <项目> <任务文件> --dry-run`；派团队头加 `--hub`
- 两者共用同一套模型解析：项目 registry > 项目 `.opencode`；团队 `teams.model` > hub 配置；解析不到直接报错
- 运行记录：hub 的 `team/dispatch-out/runs.jsonl`（本机数据，不入库）；`node bin/team-status.mjs` 可查

## 本机特有的数据（不随包/仓库走）

- 模型 API key（建议环境变量）
- `~/.config/opencode/` 下的个人全局配置
- hub 的 `team/registry.json`、`.opencode/agents/team/*.md`、`.opencode/team-kit.json`、`team/dispatch-out/`
- 各子项目的 `.opencode/team-hub.json` 与四件套

换电脑时这些都要重建：`/team/setup` → `/team/add-project` → `/team/new` → `/team/verify`。

## 版本路线

- **v1**：Git 模板仓库形态，零 npm 发布成本
- **v2（v1.1，当前）**：插件化 + npm 包 `opencode-team-kit`；任意目录 `/team/setup` 即成 hub；GUI / TUI 面板随包提供
- **v3**：仓库与 hub 彻底分离——本仓库只做插件源码，hub 实例一律在独立目录
