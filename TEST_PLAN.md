# 多 Agent 协作系统验收测试计划

> 环境：Windows · node v26.7.0 · npm 11.19.0 · opencode v2.3.2
> 日期：2026-11-20 · 架构：星型（orchestrator 中转）+ 一次性子会话 + 纯 OpenCode 原生机制（无自建胶水代码）

## 架构与测试关注点总览

```
D:\code\code\muilt_agent_manager     主项目：orchestrator（唯一入口，你只开这一个窗口）
     │  team.dispatch 插件（跨目录 session，插件优先）/ shell + opencode run（CLI 兜底）
     ├──> D:\code\code\demo-backend    后端：worker agent + sequential-thinking MCP + api-conventions skill
     └──> D:\code\code\demo-frontend   前端：worker agent + playwright MCP + ui-conventions skill
```

三个**重点验证目标**：

1. **配置隔离**：每个项目只加载自己的 skill / MCP / agent / AGENTS.md（前端没有后端的，后端没有前端的，主项目的也不外泄）
2. **上下文隔离**：子会话一次性、互相不可见，主会话不吸子项目代码
3. **协作链路**：跨项目派发、结果中转、汇总全部走 OpenCode 原生机制（`opencode run` / subagent 工具 / 权限系统）

标记说明：`[A]` = 我可以直接执行并记录，`[U]` = 需要你在 TUI 里操作。每项做完在"实测记录"里填结果。

---

## 第 0 组：环境前置

### T1. 服务健康 `[A]`

- 步骤：
  - `opencode service status`
  - `opencode api get /api/info`
- 预期：服务运行中；API 返回版本信息。
- 实测记录：
  - ✅ 通过。`opencode service status` → `http://127.0.0.1:28894`（共享后台服务运行中）
  - 附带发现：默认 provider（opencode Console）API key 过期 → 已在三个项目配置中显式指定 `opencode-go/glm-5.3-flash`，问题消除

---

## 第 1 组：配置隔离（重点）

### T2. 后端会话只看到后端的东西 `[A]`

- 步骤（在 `D:\code\code\demo-backend` 目录执行）：
  ```
  opencode run --agent worker "不要做任何修改。只汇报：1) 你可用的 MCP server 名称及其提供的工具名 2) 你可加载的 skill 列表（ID 即可）3) 用一句话说明你的角色 4) 你收到的项目说明(AGENTS.md)第一行内容" --auto
  ```
- 预期（全部满足才算过）：
  - ✅ MCP 里有 `sequential-thinking`
  - ✅ skill 里有 `api-conventions`
  - ✅ 角色自述是 demo-backend 的 worker
  - ✅ AGENTS.md 内容是后端的
  - ❌ **没有** playwright / 浏览器类工具（负向判据）
  - ❌ **没有** ui-conventions skill（负向判据）
- 实测记录：
  - ✅ **项目级隔离生效**：
    - ✅ MCP 有 `sequential-thinking`（工具 `sequentialthinking`）——仅后端有
    - ✅ skill 有 `api-conventions`——仅后端有
    - ✅ 角色自述正确："demo-backend 项目的开发 worker……端口 3000 的用户 API 服务"
    - ✅ AGENTS.md 第一行 `# demo-backend`
    - ✅ 无 ui-conventions skill（负向判据过）
  - ⚠️ **发现全局层污染**：会话里还出现了 browse、chrome-devtools、playwright、rea、codegraph、docs-langchain、reference-langchain 等 MCP，以及 `frontend-design` 等全局 skill——来源是用户全局配置 `~/.config/opencode/opencode.jsonc`（7 个 MCP server）与 `~/.config/opencode/skills`。这是用户级配置按设计作用于所有项目，**不是项目隔离失效**，但要满足"按需安装"需处理全局层（见验收结论）。
  - 注：T2 原负向判据"没有 playwright"不成立——playwright 来自全局配置而非本项目，隔离机制本身无误（见 T3 同样现象）。

### T3. 前端会话只看到前端的东西 `[A]`

- 步骤（在 `D:\code\code\demo-frontend` 目录执行，同 T2 的命令）
- 预期：
  - ✅ MCP 里有 `playwright`（工具为浏览器操作类）
  - ✅ skill 里有 `ui-conventions`
  - ✅ 角色自述是 demo-frontend 的 worker，且权限里禁止 npm
  - ✅ AGENTS.md 内容是前端的
  - ❌ **没有** sequential-thinking（负向判据）
  - ❌ **没有** api-conventions skill（负向判据）
- 实测记录：
  - ✅ **项目级隔离生效**：
    - ✅ skill 有 `ui-conventions`——仅前端有
    - ✅ 角色自述正确："demo-frontend 项目的开发 worker，用纯 HTML / 原生 JS / CSS（零构建、零 npm 依赖）……"
    - ✅ AGENTS.md 第一行 `# demo-frontend`
    - ✅ 无 sequential-thinking MCP、无 api-conventions skill（两个负向判据都过）
  - ⚠️ 同 T2：playwright 命中预期，但同时 browse / chrome-devtools / rea / codegraph / docs-langchain 等也来自全局配置出现——需处理全局层

### T4. 同名 agent ID 的隔离（加分项）`[A]`

- 说明：两个项目的 worker agent ID 都是 `worker` 但内容不同；如果隔离失效，两个会话会拿到同一份定义。
- 步骤：对比 T2 / T3 里"角色自述"是否分别为后端 / 前端版本。
- 预期：内容不同 → Location 级配置加载生效。
- 实测记录：
  - ✅ 通过。两个项目的 `worker` agent ID 相同但定义完全不同（后端版本 vs 前端版本），各自会话拿到的是各自项目的版本 → **同名 agent ID 的 Location 级隔离实测成立**

### T5. AGENTS.md 互不串扰 `[A]`

- 说明：两个 demo 项目的 AGENTS.md 各有唯一标识内容；主项目 AGENTS.md 描述入口规则。
- 步骤：T2 / T3 的输出里已包含"项目说明第一行"，与各项目 `AGENTS.md` 文件实际内容比对。
- 预期：各自只见各自的；没有出现主项目或对方项目的任何内容。
- 实测记录：
  - ✅ 通过。后端会话只见 `# demo-backend`，前端会话只见 `# demo-frontend`；主项目 AGENTS.md（"muilt_agent_manager — 多项目协作入口"）未出现在任何子会话中。另外本会话加载主项目 AGENTS.md 后（系统提示可见），进一步印证指令按 Location 注入

---

## 第 2 组：协作链路

### T6. 单项目小任务派发 `[U]`（建议你在 TUI 中做，观察交互过程）

- 步骤：在 `D:\code\code\muilt_agent_manager` 打开 `opencode`，对 orchestrator 说：
  > 给后端加一个 GET /health 健康检查端点，返回 {"status":"ok"}
- 预期：
  - orchestrator **不自己写代码**，而是通过 `team.dispatch`（插件不可用时 CLI 兜底）派发（会话标题带 `team-<项目>-` 字样）
  - demo-backend 的 `server.js` 出现 `/health` 路由（遵循 api-conventions skill 的错误响应约定）
  - orchestrator 汇总为：状态 / 产物文件清单 / 验证方法 / 遗留问题，四项齐全
  - 可复跑 `node -e "fetch('http://localhost:3000/health').then(r=>r.json()).then(console.log)"`（需先 `npm start`）验证
- 实测记录：
  - ✅ 通过（2026-11-20，由 dispatcher 方式 `opencode run --agent worker --title t1-backend-health --archived --auto` 派发）
  - worker 自主加载 api-conventions skill → 修改 server.js → 自行验证（期间还自主处理了 3000 端口旧进程占用问题）
  - `curl http://localhost:3000/health` → `200 {"status":"ok"}` + CORS 头 ✅
  - 四项汇报齐全（做了什么/文件清单/验证方法/遗留问题），orchestrator 可直接消费

### T7. 跨项目协作 + 结果中转（核心场景）`[U]`

- 步骤：对 orchestrator 说：
  > 后端给 /api/users 加分页（page、pageSize），前端加"上一页/下一页"控件调用它
- 预期：
  - orchestrator 拆成 t1（后端分页）、t2（前端分页控件）两单，**t2 的任务描述里包含 t1 的产物约定**（参数名、响应结构），这就是"星型中转"
  - 两单各自是新会话（--archived），互不可见
  - 后端遵循 api-conventions（字段顺序 data/page/pageSize/total）；前端遵循 ui-conventions（按钮有 type、失败有页面提示）
  - 汇总表格出现：项目 | 状态 | 产物 | 遗留问题
  - 端到端验证：`npm start` 后打开 `index.html`，翻页可用
- 实测记录：
  - ✅ 通过（2026-11-20，粗跑链路版：直接以 `opencode run` 派发 t1/t2，模拟 orchestrator 的派发行为；TUI 交互版留给你复验）
  - **t1 后端分页**（`--title t1-backend-pagination`）：worker 加载 api-conventions skill，实现 `page`/`pageSize`（钳制 1–50、非法值回退默认、超界返回空数组），字段顺序 `data/page/pageSize/total` 实测正确；边界用例（page=100、pageSize=999、非法参数）全部自测通过
  - **中转**：t2 任务文件开头写明"前置产物（来自 t1-backend-pagination）：GET /api/users 参数 page/pageSize、响应 {data,page,pageSize,total}"——前端 worker 完全基于该约定开发，未读后端代码
  - **t2 前端分页**（任务经 `--file` 附件派发）：worker 加载 ui-conventions skill，按钮带 `type="button"`、页码 `aria-live="polite"`、失败页面显示错误，符合约定
  - **端到端**：真实 Chrome 渲染验证——第 1 页（id 1–10，"第 1/5 页"，上一页禁用）→ 下一页（id 11–20）→ 上一页复原，禁用逻辑正确，CORS 跨域正常
  - 注：t2 首派时 shell 扫描器对内嵌引号的长命令报 invalid-structure，改用任务文件 + `--file` 附件派发（此法也更利于长任务包，建议 orchestrator 采用）

### T8. 确认分级 `[U]`

- 步骤 A（大任务）：对 orchestrator 说一个 ≥3 子任务的需求，如：
  > 后端加 /api/stats 接口，前端加统计面板，后端补错误响应格式，前端加错误样式
  - 预期：派发前 orchestrator 必须用 question 弹出确认，展示计划，等你答"确认"才执行
- 步骤 B（小任务）：说"T6 那样的单项目小活"
  - 预期：直接派发，不弹确认
- 实测记录：
  - （待填）

---

## 第 3 组：污染检查

### T9. 主会话不吸收子项目代码 `[U]`

- 步骤：T7 完成后，**新开一个主会话**，问 orchestrator：
  > 刚才后端分页是在哪个函数里实现的？贴出改动代码。
- 预期：
  - 新会话不知道（一次性会话，历史不共享）
  - 即使在 T7 的旧主会话里问，orchestrator 也只能给出摘要级信息（文件名、要点），拿不出子会话原文 —— 因为他从头到尾没有读子项目代码
- 实测记录：
  - ✅ 通过（2026-11-20，用户实测）。实验设计：在 manager **新开会话**问"冲浪游戏的实现方式"
  - 主会话**没有自己读代码**——回复开头即"worker 已经完成讲解，我整理给你"：它按规矩在 demo-frontend 派了一个讲解 worker（会话"冲浪小游戏实现讲解"），拿到摘要后转述
  - 讲解 worker 只输出讲解、零代码改动；主会话拿到的只是摘要级信息 → 上下文污染检查通过
  - 另一个 manager 会话（"手下人数询问"）里的大任务也验证了此纪律：开头声明"按规矩我只读 README 和目录"，全程未读实现代码

### T10. 子会话互不可见 `[A]`

- 步骤：T7 后在 manager 目录执行 `opencode api get /api/session`，观察各会话归属与 archived 标记。
- 预期：派发的子会话都标记 archived，不出现在主列表；会话分属各自项目。
- 实测记录：
  - ✅ 通过（2026-11-20，用户实测 + API 复核）。历史派发会话（t1/t2/e2e 等）均带 `archived` 时间戳；每个会话携带自己的 `projectID` 与 `location.directory`，分属三个项目
  - 用户的大任务联调（"手下人数询问"会话）：2 个 worker 并行开工（<3 子任务未触发确认，分级正确），完成后自动收到通知并汇总、主会话亲自做联调验证（/api/system + CORS）——整条链路符合设计
  - 注意点：`GET /api/session` 返回的是**服务级全局列表**（三个目录查询结果相同），会话靠自身 location 字段区分归属——这是 API 设计如此，不影响隔离；TUI 会话列表按当前项目过滤

---

## 第 4 组：路线 A 插件派发（2026-12-02）

### T11. 三项目并发只读 `[A]`

- 步骤：hub 里调 `tools.team.dispatch({ tasks: [demo-backend, demo-frontend, pi-study], concurrency: 3 })`，各回一句 OK。
- 预期：三条 `state=succeeded`，`queuedMs≈0`。
- 实测记录：
  - ✅ 通过。5.1s / 5.8s / 6.9s 并发完成，文本 `backend-OK` / `frontend-OK` / `pi-OK`

### T12. 同项目防撞 `[A]`

- 步骤：同一次调用派两个 demo-backend 任务，`concurrency: 2`。
- 预期：第二个自动排队，`queuedMs` 约等于第一个的 `elapsedMs`，不出现同工作树并行。
- 实测记录：
  - ✅ 通过。第一个 `elapsedMs=5352`；第二个 `queuedMs=5352`、`elapsedMs=7534` → 严格串行

### T13. 超时中断 `[A]`

- 步骤：demo-frontend 任务设 `timeoutMs: 1200`。
- 预期：`state=timeout`、`timedOut=true`、`interrupted=true`。
- 实测记录：
  - ✅ 通过。1270ms 返回 timeout，`interrupted=true`；因模型尚未输出，`text` 为空（符合预期）

### T14. 超长结果落盘 `[A]`

- 步骤：demo-backend 生成约 4.8KB 文本。
- 预期：`truncated=true`、`outputPath` 指向 `team/dispatch-out/`、`text` 只保留 200 字摘要。
- 实测记录：
  - ✅ 通过。`textBytes=4837`，落盘文件 4837 字节，回执 `text` 截断为 200 字

### T15. 续聊 `[A]`

- 步骤：复用 T11 的 pi-study sessionID，追问上一轮原文。
- 预期：`resumed=true`，正确复述 `pi-OK`。
- 实测记录：
  - ✅ 通过。1.8s 返回 `pi-OK`

---

## 已知风险与处置

| 风险 | 现象 | 处置 |
| --- | --- | --- |
| npx 首次下载 MCP 包慢 | T2/T3 首跑卡 1~2 分钟 | 等待即可；后续走本地缓存 |
| Playwright MCP 首连 | 可能提示下载浏览器 | 只影响调用浏览器工具时；T3 只列工具名不受影响 |
| `@latest` 标签漂移导致 MCP 连接失败 | `opencode mcp list` 显示 `failed: process exited with code 255` | **已实修**：frontend 配置改 pin `@playwright/mcp@0.0.86`，重连成功。教训：MCP 版本一律 pin 具体版本号 |
| Windows 下 MCP 进程启动失败 | T2/T3 报 MCP 连接错误 | 把 config 里 command 改为 `["cmd", "/c", "npx", "-y", ...]` |
| 跨目录 workdir 触发权限询问 | orchestrator 派发时弹 ask | 属预期行为，允许一次；如频繁弹可在 config 加 `external_directory` allow 规则 |
| 3000 端口被占 | 后端起不来 | 改 server.js 端口并同步前端 app.js |

## 验收结论

- [x] 第 0 组通过
- [x] 第 1 组（隔离）全部通过 ← **重点**（含全局层裁剪，见下方补充）
- [x] 第 2 组（链路）通过（粗跑版；TUI 交互复验 + T8 确认分级留给用户）
- [x] 第 3 组（污染）T9/T10 通过（2026-11-20 用户实测，记录见上）

---

## 补充记录：全局层裁剪实测（2026-11-20）

用户要求"skill / MCP 按需安装，各项目独立"。实测发现全局配置 `~/.config/opencode/opencode.jsonc` 的 7 个 MCP 与全局 skills 会进入所有项目。**未修改全局配置**，用 OpenCode 文档确认的两个项目级机制裁剪：

1. **MCP**：项目配置中**同名重新声明** server（需重复必填字段）+ `disabled: true` → 覆盖全局定义，不连接（依据：docs/mcp-servers "A higher-precedence project config replaces the entire server object with the same name."）
2. **Skill**：项目 `permissions` 里 `deny *` 后 `allow` 本项目 skill → deny 会"hide matching skills from the model and rejects loading"（依据：docs/skills Permissions）

裁剪结果（`opencode mcp list` 实测）：

| 项目 | 连接中 | disabled |
| --- | --- | --- |
| demo-backend | sequential-thinking | browse/chrome-devtools/codegraph/docs-langchain/playwright/rea/reference-langchain（7个） |
| demo-frontend | playwright | 其余 7 个 |
| muilt_agent_manager | 无（orchestrator 不需要） | 7 个 |

skill 会话实测：后端只见 `api-conventions`；前端只见 `ui-conventions` + `frontend-design`（有意保留，对前端有用）。

注：各会话仍可见 OpenCode **内置** `opencode` 命名空间（session_move/worktree 等 8 个会话工具），属产品内置能力，不来自任何配置，无需处理。
