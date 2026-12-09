# opencode-team-kit

OpenCode 多 agent 团队协作 Kit：把一台电脑上的多个代码仓库组织成一支有编制、有纪律的 AI 开发团队。一个 hub 入口负责指路、派单、查询转办与状态汇总；各项目用自己的 `.opencode` 配置隔离执行。

插件安装后，**任意目录**都可以通过 `/team/setup` 初始化成 hub，不再需要克隆模板仓库。

## 安装

```bash
opencode plugin add opencode-team-kit
```

装完重启 OpenCode。插件是全局的，但只在满足下面任一条件的目录激活团队能力：

- 目录里有 `team/registry.json`（已经是 hub）
- 全局配置里用 `options.hub` 指定了 hub（其他窗口读同一个 hub）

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
.opencode/team-kit.json       # 记录本机 kit 安装位置（bin 脚本用）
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

## Desktop GUI

在全局 `~/.config/opencode/opencode.json(c)` 里加：

```jsonc
"plugins": [
  {
    "package": "opencode-team-kit",
    "options": {
      // 可选：让其他项目窗口的 Team 面板读取这个 hub
      // "hub": "<hub 绝对路径>"
    }
  }
]
```

侧边栏 **+** → 「Team 面板」：

- 当前目录不是 hub 时显示「把此目录设为 hub」按钮（等价于 `/team/setup`）
- 当前目录是 hub 时显示项目卡片、团队、最近派发与工作流
- 「用量」tab：OpenCode Go 5 小时 / 本周 / 本月百分比、剩余与重置倒计时，以及本机今日 / 7 天 / 30 天统计

## TUI 面板

TUI 入口是 `src/tui.tsx`，只读总览：当前目录、项目/团队、Go 用量、本机今日统计、最近派发。

打开方式（任选）：

- 斜杠命令：`/team-panel`
- 快捷键：`Ctrl+X T`
- 命令面板：`Ctrl+P` 搜索 `Team`

安装/加载：

- **npm 包**：`opencode plugin add opencode-team-kit` 后，CLI 会读取包的 `./tui` 入口；若没有自动出现，在 `~/.config/opencode/cli.json` 加：

  ```json
  { "plugins": ["opencode-team-kit"] }
  ```

- **本地开发**：在 `~/.config/opencode/plugins/team-kit/` 放一个 `tui.ts` 转发到本包，OpenCode 会自动发现：

  ```ts
  export { default } from "file:///D:/你的路径/plugins/team-kit/src/tui.tsx"
  ```

  同目录再放一个 `index.ts` 占位（`export default { id: "team-kit-local", async setup() {} }`）。

> 2.5.x 的 TUI 插件读取 `cli.json` 的 `plugins`（或 `opencode.json(c)` 里带 TUI 入口的包），旧的 `tui.json` `plugin` 字段不再作为主入口。

## 用量数据

「用量」来自两处，均在本机读取：

- `GET https://opencode.ai/zen/go/v1/usage`（Bearer opencode-go key）→ `rolling` / `weekly` / `monthly` 的百分比、状态与 `resetsAt`
- `opencode stats --json --days 0|7|30` → 会话、提问、token、缓存读、成本

凭据通过 `opencode auth export` 读取（缓存 5 分钟），不回传、不打印。其他 provider 没有配额接口时只显示本机统计。

## 开发

```bash
cd plugins/team-kit
npm install
npm run check-templates   # 仓库根与包内模板是否一致
npm run build             # 构建 dist/gui-experimental.cjs
npm test                  # setup / 模型解析 / 错误摘要 / 运行记录自测
```

仓库根是模板的唯一事实来源。改完 `.opencode/`、`team/templates/`、`bin/` 后运行：

```bash
npm run sync-templates
```

再提交 `plugins/team-kit/templates/`。

## 发布

```bash
cd plugins/team-kit
npm run sync-templates
npm run build
npm pack --dry-run        # 确认 templates/ 与 src/ 都在包里
npm publish
```

发布后用户在任意机器执行 `opencode plugin add opencode-team-kit` 即可；升级用 `opencode plugin update`。

## 子项目归属标记

`/team/add-project`（或 `team_registry action=add`）会在子项目写 `.opencode/team-hub.json`，内容是所属 hub 的绝对路径。插件靠它：

- 识别子项目属于哪个 hub（不依赖全局 `options.hub`）
- 阻止把已登记的子项目再 `/team/setup` 成新 hub

该文件是本机路径，已自动加入子项目的 `.opencode/.gitignore`。

## License

MIT
