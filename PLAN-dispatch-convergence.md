# 派发路径收敛方案（2026-12-09）

> **状态：未实施。** 本文只是实施说明，仓库里没有因本文改动任何代码。
> **适用仓库：** `my-team-hub`（仓库根）。
> **一句话目标：** 把「插件 `team.dispatch`」定为生产路径、「`bin/team-dispatch.mjs`」定为兜底，并把两者的模型解析、运行记录、文档全部对齐。

---

## 0. 实施前先确认（默认决策）

下面三项是方案成立的前提。若在另一台电脑上想改，先改这一节，再动代码。

| # | 决策 | 默认值 |
|---|---|---|
| 1 | 生产路径 | **插件 `team.dispatch` 优先，CLI 兜底** |
| 2 | 运行记录位置 | `team/dispatch-out/runs.jsonl`（该目录已被 `.gitignore` 忽略） |
| 3 | 本轮范围 | **全做**：模型解析 + 运行记录 + `team-status` + 文档；GUI 只修数据源，不加功能 |

---

## 1. 背景：为什么要收敛

### 1.1 两条路径能力对照（审计结论）

| 能力 | 插件 `team.dispatch` | CLI `team-dispatch.mjs` |
|---|---|---|
| 模型解析 | 只看 `registry`（task > team/project） | 项目 `.opencode` 配置 > registry；团队 hub 配置 > `teams.model` |
| 模型校验 | 无，坏模型运行时报错 | 先跑 `opencode models` 校验 |
| 无模型时 | 拒绝建会话 | 直接报错 |
| 任务包 | 只能内联 prompt | `--file` 附件 / stdin |
| 并发 | 默认 2，上限 8 | 无限制 |
| 同项目排队 | 有（`withDispatchLock`） | 无 |
| 超时/中断 | 有，`interrupt` | `--wait --timeout` |
| 默认行为 | **前台等**（`wait:true`） | **后台跑** |
| 完成通知 | 合成消息自动推回父会话 | 只写 `status.json`，要自己看 |
| 重启存活 | 否（watcher 在插件进程里） | 是（detached runner） |
| 结果处理 | 超 4KB 落 `team/dispatch-out/` | 全量日志 + `status.json` |
| 失败回执 | `describeSessionFailure` 取错误首行 | `state=failed` + error |
| 可观测性 | 会话列表 / 合成消息 | `status.json` + 日志文件 |
| 续聊 | `tasks[].sessionID` | `--resume` / `--session` |
| 空跑 | 无 | `--dry-run` |

互补点：插件赢在「异步回执 + 并发 + 排队」，CLI 赢在「确定性 + 重启存活 + 可审计」。

### 1.2 文档现在是打架的

- `AGENTS.md`：「派单一律走 `node bin/team-dispatch.mjs`，禁止裸 opencode run」
- `README.md`：「派发优先走插件工具 `team.dispatch`；CLI 兜底」
- `.opencode/agents/orchestrator.md`、两个团队头 agent、`team-ops` skill：插件优先，长任务 `wait:false`
- `.opencode/commands/team/model.md`：「派发统一走 CLI」

**5 处说插件优先，2 处说必须 CLI。** 这是同一件事不同会话给出不同行为的根因。

### 1.3 GUI 现状

`plugins/team-kit/src/gui.tsx`（932 行）目前是**配置台**，不是任务看板：

- **有：** 项目卡片（目录/描述/能力/MCP/skills/模型来源）、接入/移除/验收（发 `/team/...` 命令给当前会话）、模型下拉（直接改 registry）、团队列表/成员编辑/切换、最近 20 条会话。
- **没有：** 派发任务、运行中队列、任务状态、日志/回执全文、失败原因、token/成本显示、任务历史筛选。
- 关键：RPC 里的 `status` 是「项目配置状态」，不是「派发状态」。
- 构建是手动的（`package.json` 没有 build script），产物名 `gui-experimental`。

**结论：** 本轮不改 `gui.tsx`，只修它依赖的 `status` RPC。任务可见性用 `/team/status` 解决，不扩 GUI。

### 1.4 三个真实风险

1. **模型解析会分叉（目前潜伏）**：当前 5 个项目都没在 `.opencode` 配 model，registry 是唯一来源，所以还没炸。一旦某个项目配了 model，会出现 GUI 显示 A、CLI 用 A、插件用 B。
2. **团队模式兜底不同**：CLI 是「hub 配置 > team.model」，插件只有「team.model」。
3. **默认行为相反**：插件默认前台等，CLI 默认后台；hub 重启会丢插件回执（sessionID 还在，但得手动捞）。

---

## 2. 改动总览

| 类型 | 文件 | 作用 |
|---|---|---|
| 新增 | `plugins/team-kit/src/model.mjs` + `model.d.mts` | 唯一的模型解析入口 |
| 新增 | `plugins/team-kit/src/runs.mjs` + `runs.d.mts` | 运行记录读写 |
| 新增 | `plugins/team-kit/model-selftest.mjs` | 解析优先级 fixture 自测 |
| 新增 | `plugins/team-kit/runlog-selftest.mjs` | 记录追加/解析/轮转自测 |
| 新增 | `bin/team-status.mjs` | 读 `runs.jsonl` + `status.json` 的只读汇总 |
| 修改 | `bin/team-dispatch.mjs` | 改用共享解析；完成时写运行记录 |
| 修改 | `plugins/team-kit/src/index.ts` | dispatch 用共享解析；status RPC 修正；写运行记录 |
| 修改 | `AGENTS.md` / `INSTALL.md` / `README.md` / `.opencode/commands/team/model.md` / `.opencode/skills/team-ops/SKILL.md` | 统一口径 |
| 不动 | `plugins/team-kit/src/gui.tsx`、`rpc.ts`、`dist/` | 无需重建 GUI |

---

## 3. 详细改动

## 3.1 新增 `plugins/team-kit/src/model.mjs`

沿用仓库已有模式（`dispatch-error.mjs` + `dispatch-error.d.mts`）：纯函数、不 `process.exit`、不打印。

```js
// plugins/team-kit/src/model.mjs
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export function stripJsonc(text) { /* 从 bin/team-dispatch.mjs 原样搬过来 */ }

export function readProjectConfig(dir) {
  const candidates = [
    join(dir, ".opencode", "opencode.json"),
    join(dir, ".opencode", "opencode.jsonc"),
    join(dir, "opencode.json"),
    join(dir, "opencode.jsonc"),
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      return { ok: true, value: JSON.parse(stripJsonc(readFileSync(file, "utf8"))), file }
    } catch (e) {
      return { ok: false, error: String(e), file }
    }
  }
  return { ok: true, value: {}, file: "" }   // 没有配置 = 空配置，不是错误
}

export function readProjectModel(dir) {
  const r = readProjectConfig(dir)
  if (!r.ok) return r
  return { ok: true, model: normalizeModel(r.value?.model), file: r.file }
}

export function normalizeModel(v) { /* 从 bin/team-dispatch.mjs 原样搬过来 */ }

export function parseModelRef(value) { /* 从 plugins/team-kit/src/index.ts 原样搬过来 */ }

export function resolveModel({ mode, projectDir, hubDir, registryModel, override }) {
  const o = String(override || "").trim()
  if (o) return { model: o, source: "任务参数", file: "" }

  const dir = mode === "team" ? hubDir : projectDir
  const cfg = readProjectModel(dir)
  if (!cfg.ok) return { model: "", source: "配置解析失败", file: cfg.file, error: cfg.error }
  if (cfg.model) {
    return { model: cfg.model, source: mode === "team" ? "hub 配置" : "项目配置", file: cfg.file }
  }

  const reg = normalizeModel(registryModel)
  if (reg) return { model: reg, source: "registry", file: "" }
  return { model: "", source: "无", file: "" }
}
```

`model.d.mts`：

```ts
export function stripJsonc(text: string): string
export function readProjectConfig(dir: string):
  | { ok: true; value: any; file: string }
  | { ok: false; error: string; file: string }
export function readProjectModel(dir: string):
  | { ok: true; model: string; file: string }
  | { ok: false; error: string; file: string }
export function normalizeModel(v: unknown): string
export function parseModelRef(value?: string | null):
  | { providerID: string; id: string; variant?: string }
  | undefined
export function resolveModel(opts: {
  mode: "project" | "team"
  projectDir: string
  hubDir: string
  registryModel?: string
  override?: string
}): { model: string; source: string; file: string; error?: string }
```

**如果 `tsc` 不认 `.mjs` 的类型**：先补同目录 `.d.mts`（应有先例）；仍不行就在 `tsconfig.json` 加 `"allowJs": true`。不要为此改 `moduleResolution`。

## 3.2 改 `bin/team-dispatch.mjs`

1. 顶部新增：

```js
import { stripJsonc, normalizeModel, readProjectModel, readProjectConfig, resolveModel } from "../plugins/team-kit/src/model.mjs"
import { appendRunRecord } from "../plugins/team-kit/src/runs.mjs"
```

2. 删除本地重复实现：`stripJsonc`、`normalizeModel`、`readProjectModel`。
   `readJsonc`（读 registry 用）保留，内部继续用 `stripJsonc`。

3. 替换模型解析段（搜索 `const cfg = readProjectModel(workdir)` 附近的整块）：

```js
const entryModel = normalizeModel(entry.model)
const r = resolveModel({
  mode: isTeam ? "team" : "project",
  projectDir: workdir,
  hubDir: HUB_DIR,
  registryModel: entryModel,
  override: modelOverride,
})
const model = r.model
const modelSource = r.source
```

- 无模型时的报错文案沿用，补上 `r.file`（配置解析失败时）。
- `--dry-run` 输出增加：`模型来源: ${r.source}${r.file ? `（${r.file}）` : ""}`。

4. `assertModel` 保留不动。

5. 运行记录：在 `runJob` 的 `close` 分支、`updateStatus` 之后追加（`error` 分支、超时分支同样补）：

```js
appendRunRecord(HUB_DIR, {
  mode: job.meta.mode,
  target: job.meta.project,
  agent: job.meta.agent,
  model: job.meta.model,
  title: job.meta.title,
  sessionID: sessionID || null,
  state,
  elapsedMs: Date.parse(endedAt) - Date.parse(startedAt),
  exitCode,
  timedOut,
  error: state === "failed" ? lastNonEmptyLine(tail).slice(0, 240) : null,
  log: job.log,
  status: job.status,
}).catch(() => {})
```

`lastNonEmptyLine` 是一个 3 行小工具（按 `\r?\n` 取最后一条非空，截 240 字）。不要把它做成“解析错误”，只做 best-effort 摘要。

## 3.3 改 `plugins/team-kit/src/index.ts` — `team.dispatch`

1. 顶部新增：

```ts
import { resolveModel } from "./model.mjs"
import { appendRunRecord } from "./runs.mjs"
```

删除本地 `parseModelRef`（改用共享）。

2. 替换 dispatch 里的模型解析（搜索 `const modelRef = parseModelRef(...)` 上方那几行）：

```ts
const resolved = resolveModel({
  mode: teamName ? "team" : "project",
  projectDir: teamName ? localDir : directory,
  hubDir: localDir,
  registryModel: teamName ? team?.model : project?.model,
  override: task.model,
})
const model = resolved.model || null
const modelSource = resolved.source
const modelRef = model ? parseModelRef(model) : undefined
```

3. 无模型拒绝建会话的逻辑保留，错误文案改为列出三个来源：

```ts
error: `未解析到模型（任务参数 / ${
  teamName ? "hub 配置" : "项目 .opencode 配置"
} / registry 均为空）：请在 registry 配 model，或在该项目 .opencode/opencode.json 配 model，或在任务里传 tasks[].model`
```

4. 结果对象里补 `modelSource`（便于回执和排障）：
   - `wait:true` 分支：`{ ...locked.value, modelSource, queuedMs }`
   - `wait:false` 返回值：加 `modelSource`
   - `collectResult` 内部不用改；由调用方带上。

5. 运行记录（全部 best-effort，失败不影响派发）：

- `wait:true`：`collectResult` 返回后、return 前写一条。
- `wait:false`：在 `chainWatcher` 里 `collectResult` 之后、`pushReceipt` 之前写；`chainWatcher` 的 catch 分支写 `state:"failed"`。
- 建会话/派发抛错：外层 catch 写一条 failed。

记录字段与 CLI 一致：

```ts
await appendRunRecord(localDir, {
  mode: teamName ? "team" : "project",
  target,
  agent,
  model,
  modelSource,
  sessionID,
  state: result.state,
  elapsedMs: result.elapsedMs,
  queuedMs: result.queuedMs ?? locked?.waitedMs ?? 0,
  timeoutMs: timeoutMs || 0,
  error: result.error ?? null,
  outputPath: result.outputPath ?? null,
  bytes: result.textBytes ?? 0,
})
```

## 3.4 改 `plugins/team-kit/src/index.ts` — `status` RPC（GUI 数据源）

现在的问题：只读 `.opencode/opencode.json`；相对 `p.directory` 没有拼到 hub；和实际派发解析不一致。

替换 `status` 方法里的逐项目循环体：

```ts
const dir = /^[A-Za-z]:[\\/]/.test(p.directory) || p.directory.startsWith("/")
  ? p.directory
  : resolve(hubDir!, p.directory)

const cfg = readProjectConfig(dir)
const projectModel = cfg.ok ? normalizeModel(cfg.value?.model) : ""

const resolved = resolveModel({
  mode: "project",
  projectDir: dir,
  hubDir: hubDir!,
  registryModel: p.model,
})

let mcp: { name: string; disabled: boolean }[] = []
let skills: string[] = []
try {
  const servers = cfg.ok ? (cfg.value?.mcp?.servers ?? {}) : {}
  mcp = Object.entries(servers).map(([n, s]: any) => ({ name: n, disabled: !!s?.disabled }))
} catch {}
try {
  skills = (await readdir(join(dir, ".opencode", "skills"), { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
} catch {}

return {
  name,
  directory: p.directory,
  description: p.description,
  capabilities: p.capabilities ?? [],
  mcp,
  skills,
  model: p.model ?? null,
  projectModel: projectModel || null,
  effectiveModel: resolved.model || null,
  modelSource: resolved.source,   // 新增，GUI 可选展示
}
```

`rpc.ts` 的 `status` 输出是 `{ type: "object" }`，不需要改 schema；GUI 不读 `modelSource` 也不会坏。

## 3.5 新增 `plugins/team-kit/src/runs.mjs`

```js
import { appendFile, mkdir, rename, stat, unlink, readFile } from "node:fs/promises"
import { join } from "node:path"

const MAX_BYTES = 2 * 1024 * 1024

export function runsPath(hubDir) {
  return join(hubDir, "team", "dispatch-out", "runs.jsonl")
}

export async function appendRunRecord(hubDir, rec) {
  const dir = join(hubDir, "team", "dispatch-out")
  await mkdir(dir, { recursive: true })
  const file = join(dir, "runs.jsonl")
  try {
    const s = await stat(file)
    if (s.size > MAX_BYTES) {
      await unlink(file + ".1").catch(() => {})
      await rename(file, file + ".1")
    }
  } catch {}
  const line = JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n"
  await appendFile(file, line, "utf8")
}

export async function readRunRecords(hubDir, limit = 50) {
  try {
    const text = await readFile(runsPath(hubDir), "utf8")
    return text.split(/\r?\n/).filter(Boolean).slice(-limit).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch {
    return []
  }
}
```

`runs.d.mts` 对应声明即可。

## 3.6 新增 `bin/team-status.mjs`

只读汇总，不写任何文件。

```bash
node bin/team-status.mjs [--limit 20] [--target patrol] [--json]
```

行为：

1. 读 `team/dispatch-out/runs.jsonl`（最后 `limit` 条）。
2. 兼容旧数据：扫 `$TEAM_DISPATCH_LOG_DIR` 或 `$TMPDIR/opencode/dispatch/*.status.json`，按 `sessionID` 去重合并；`runs.jsonl` 优先。
3. 按 `ts`/`endedAt` 倒序；`--target` 过滤项目/团队。
4. 表格列：`时间 | 目标 | 状态 | 耗时 | 排队 | sessionID | 错误/产物`。
5. `--json` 输出数组，便于脚本消费。
6. 找不到记录时输出「暂无派发记录」，退出码 0。

**命令接入：** 在 `.opencode/commands/team/status.md` 的第 3 步前加一步：

```md
3. 先跑 `node bin/team-status.mjs --limit 10`，把最近派发状态并入汇报；再列会话。
```

不新建 `/team/runs`，避免命令膨胀。

## 3.7 文档修改（逐文件）

### `AGENTS.md`

把「派单一律走 `node bin/team-dispatch.mjs`」那一条替换为：

```md
- **派发优先走插件工具 `team.dispatch`，禁止裸 `opencode run`**：插件按「项目 `.opencode` 配置 > `registry.projects.<项目>.model`」、团队按「hub 配置 > `teams.<团队>.model`」解析模型；解析不到直接报错，不回落免费模型。插件不可用、或需要 detached 存活时，用 `node bin/team-dispatch.mjs` 兜底（同一套解析）。改模型用 `/team/model <项目或团队> <provider/model>`。
```

### `INSTALL.md`

把「派发统一用 `node bin/team-dispatch.mjs`」那一段改为：

```md
- 派发优先用插件工具 `team.dispatch`（长任务 `wait:false`，完成后回执自动回到会话）；插件不可用、需要 `--dry-run`、或需要进程重启后仍存活时，用 `node bin/team-dispatch.mjs` 兜底。两者共用同一套模型解析。
```

### `.opencode/commands/team/model.md`

第 24 行改为：

```md
- 派发优先走插件 `team.dispatch`，CLI 兜底；两处共用同一套模型解析（项目配置 > registry；团队 hub 配置 > teams.model），禁止裸 `opencode run`
```

### `.opencode/skills/team-ops/SKILL.md`

铁律 6 改为：

```md
6. **CLI 兜底命令**：`node bin/team-dispatch.mjs <项目名|团队名> <任务文件> --title "<tX-项目-关键词>" --wait`；派团队头再加 `--hub`。Windows/macOS/Linux 通用（Node ≥20）。模型按「项目 `.opencode` 配置 > registry」；团队头按「hub 配置 > teams.model」；两处都没有直接报错。**禁止裸 `opencode run`**。插件派发的默认并发是 2、上限 8（`DISPATCH_MAX_CONCURRENCY`），CLI 不做并发限制。
```

铁律 5 末尾补一句：

```md
每次派发完成（成功/失败/超时）都会在 `team/dispatch-out/runs.jsonl` 追加一行；用 `node bin/team-status.mjs` 查看，不要只看会话列表。
```

### `README.md`

在「日常使用」里把插件/CLI 那段扩成：

```md
- 派发默认走插件 `team.dispatch`：长任务用 `wait:false`，完成后回执自动作为合成消息回到当前会话；同项目/同团队自动排队，默认并发 2。
- CLI `node bin/team-dispatch.mjs` 是兜底：`--dry-run`、插件不可用、或需要 detached 进程在 hub 重启后继续跑时使用。
- 两者共用同一套模型解析：项目「`.opencode` 配置 > registry」，团队「hub 配置 > teams.<团队>.model」；解析不到直接报错。
- 运行记录在 `team/dispatch-out/runs.jsonl`（本机数据，不入库），`node bin/team-status.mjs` 可查。
```

目录结构里补：

```text
├── bin/team-status.mjs        # 只读：派发运行记录汇总
├── plugins/team-kit/src/model.mjs   # CLI 与插件共用的模型解析
├── plugins/team-kit/src/runs.mjs    # 运行记录读写
```

---

## 4. 验证清单

### 4.1 静态与自测

```bash
node plugins/team-kit/model-selftest.mjs
node plugins/team-kit/runlog-selftest.mjs
node plugins/team-kit/dispatch-error-selftest.mjs   # 已有，回归
cd plugins/team-kit && npx tsc --noEmit
```

`model-selftest.mjs` 至少覆盖：

| 场景 | 期望 |
|---|---|
| 项目配置 A + registry B | A / `项目配置` |
| 项目无配置 + registry B | B / `registry` |
| 项目配置 A + 任务 override C | C / `任务参数` |
| 团队 hub 配置 A + team B | A / `hub 配置` |
| 团队 hub 无配置 + team B | B / `registry` |
| 全部为空 | `""` / `无` |
| `.opencode/opencode.jsonc` 带注释与尾逗号 | 正常解析 |

`runlog-selftest.mjs` 覆盖：追加一行、读回顺序、超 240 字截断、超过阈值轮转、并发追加不产生半行。

### 4.2 解析矩阵（不花钱）

```bash
node bin/team-dispatch.mjs patrol /tmp/t.md --dry-run
node bin/team-dispatch.mjs patrol-web /tmp/t.md --dry-run
node bin/team-dispatch.mjs znxs-platform /tmp/t.md --dry-run
node bin/team-dispatch.mjs patrol-web-danzhan /tmp/t.md --dry-run
node bin/team-dispatch.mjs patrol-danzhan /tmp/t.md --dry-run
node bin/team-dispatch.mjs patrol-system /tmp/t.md --hub --dry-run
node bin/team-dispatch.mjs patrol-system-1.5 /tmp/t.md --hub --dry-run
```

验收：7 条输出的 `模型 + 来源`，与 GUI 面板显示、与插件解析（自测里同一函数）完全一致。

### 4.3 运行记录与状态（需要一次真实派发，会产生模型调用）

派一个只读小任务（`wait:false`），例如「只读：列出项目根目录前 5 个文件名，不修改任何文件」。确认：

1. 立即拿到 `state: "dispatched"` + sessionID；
2. 完成后合成回执回到会话；
3. `team/dispatch-out/runs.jsonl` 多一行，字段完整；
4. `node bin/team-status.mjs --limit 5` 能看到这条；
5. 再把父会话关掉重开，`team-status` 仍能看到历史（记录在文件里，不依赖进程）。

### 4.4 文档一致性

```bash
grep -rn "一律走\|派发统一\|必须走" AGENTS.md INSTALL.md README.md .opencode/commands .opencode/skills
```

期望：不再出现「必须/一律走 CLI」的绝对表述（兜底说明除外）。

---

## 5. 实施顺序与回滚

1. `model.mjs` + `model.d.mts` + `model-selftest.mjs`（不改调用方，可独立验证）
2. CLI 切共享解析 → 跑 4.2 矩阵
3. 插件 `dispatch` + `status` RPC 切共享解析
4. `runs.mjs` + 两个写入点 + `team-status.mjs`
5. 文档

每一步单独提交。任何一步出问题单独 revert；第 1 步是唯一结构性改动（跨目录 import），其余都是局部替换。

---

## 6. 风险与未决问题

- **TS 解析 `.mjs`**：仓库已有 `.mjs + .d.mts` 先例（`dispatch-error`）；不认就加 `allowJs: true`。
- **CLI 不再完全独立**：会 import `plugins/team-kit/src/model.mjs`。若必须让 `bin/` 单独可拷走，改成两处各留实现 + `model-selftest` 对拍；默认不走这条。
- **行为变化**：插件开始优先读项目 `.opencode` 配置。当前 5 个项目都没配 model、hub 也没配，所以**今天零行为变化**；只是以后不再分叉。
- **并发追加**：单行 < 4KB，POSIX `O_APPEND` 原子；不需要锁。Windows 上 `rename` 可能因目标存在失败，轮转前先 `unlink`。
- **错误摘要**：CLI 的 `error` 是日志最后一条非空行，best-effort，不保证是根因；根因仍看 `log`/`status.json`。
- **GUI**：本轮不加派发/队列；只修数据源。要任务可见性用 `/team/status`。

---

## 7. 另一台电脑上的注意事项

- 这是 git 仓库。`team/registry.json`、`team/dispatch-out/`、`.opencode/agents/team/*.md` 是**本机实例数据，不入库**，不要从这台机器复制过去；到新机器用 `/team/add-project`、`/team/new` 重建。
- 新机器需要 Node ≥ 20；GUI 若已构建过则不用动 `dist/`。
- 实施前先确认新机器仓库的 `bin/team-dispatch.mjs` 与 `plugins/team-kit/src/index.ts` 没有额外本地改动；本文用“代码片段”定位，不依赖行号。
- 提交、推送、重启服务仍按单独确认处理。

---

## 附录 A：审计证据（摘要）

- Orca 与 team 共用同一个 `opencode` 内核与 `deepseek-v4.1-flash`，差别在外壳；Orca 每会话注入 34KB 指令、长驻会话、群聊唤醒，实测单轮 314s/183s、两次手动取消（84s/838s）。
- 团队头长会话 `ses_db1c34a99ffec3Xg9GeL774X8f`（「巡视任务列表增加详情统计列」）：53 个请求、321 次模型调用、220 轮工具调用；prompt 从 2.4 万涨到 49.4 万（input 773 + cache_read 493,440），未触发压缩（模型窗口 100 万，默认 15% buffer，阈值约 85 万，`time_compacting = NULL`）。
- 结论：opencode 的压缩是“防溢出”不是“控延迟”；一需求一会话 + 交接摘要才是正解。
- GUI 932 行、插件 780 行；GUI 是配置台不是任务看板，`status` RPC 不是派发状态。

## 附录 B：`runs.jsonl` 记录格式

```json
{"ts":"2026-12-09T08:00:00.000Z","mode":"team","target":"patrol-system","agent":"team/patrol-system","model":"opencode-go/deepseek-v4.1-flash","modelSource":"registry","sessionID":"ses_...","state":"succeeded","elapsedMs":12345,"queuedMs":0,"timeoutMs":0,"exitCode":0,"error":null,"outputPath":null,"bytes":1234}
```

- `state`：`dispatched` | `succeeded` | `failed` | `timeout` | `cancelled` | `unknown`
- `mode`：`project` | `team`
- `error` 最长 240 字；`outputPath` 只在结果 > 4KB 时出现。
