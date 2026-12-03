# 团队记忆库

派发管道的自动工作日志。每单干完，钩子自动拍下「信封」：派了什么、成没成、现场 git 有什么 commit、留了啥尾巴。agent 无感，零 token。

## 这本账是什么

- 输入只有一个：派发结果（OpenCode 会话 ID、状态、回执）。
- 输出只有两样：`inbox/` 里的回执原文，`events/` 里的一页事件卡片。
- 自动记账不调用任何模型；检索用 `scripts/query.mjs`（纯 Node，只读）。
- 日终史官（把零散事件归纳成项目活页）是后续阶段，未上线前不手写 `projects/`。

## 谁能写、写什么

| 目录 | 谁写 | 说明 |
|---|---|---|
| `inbox/` | 只有脚本自动写（`remember.mjs` / `import-sessions.mjs`） | L0 原始回执，全量保真，一单一文件 |
| `events/` | 只有脚本自动写 | L1 事件卡片，一单一文件 |
| `projects/` | 只有日终史官维护 | L2 项目活页，一项目一页（模板见 `projects/_TEMPLATE.md`） |
| `digest/` | 只有日终史官维护 | L2 月度时间线 |
| `decisions/` | 史官起草后经主人确认才转正 | L3 拍板 |
| `playbooks/` | 复盘时人工整理 | 套路与经验 |
| `loadouts/` | 人工整理 | 装备表：派单时必带的卡（一 bot/项目一个 md） |

- `decisions/`：史官起草的草稿先放 `inbox/drafts/`，**主人一句「可以」确认后才转正入库**。
- `verified` 翻牌：对账后改（本阶段未接）。
- 人只做一件事：L3 确认。

## 每条记录只留四样

干了什么 / 拍板了什么 / 遗留什么 / 下次注意什么。

## 史官整理三纪律（v2）

日终史官处理积压卡片时，用 `scripts/scribe.mjs` 守住三条硬规矩（都可在临时目录复现，见 `scripts/scribe-selftest.mjs`）：

1. **积压分批 + 断点续跑**：`next` 取下一批，`ack` 才推进；进度落 `private/scribe-progress.json`。中途断了再跑，还是同一批，不会重复也不会漏。
2. **单个场景文件 ≤256KB，只许变小不许变大**：`guard` 把超标的 `projects/*.md` 截到 256KB 以内，优先删最旧条目、保留较新结论；被截断过的文件之后只允许缩小。`write` 拒绝把已满额/已截断的文件变大。
3. **按对话发生时间排序**：`next` 按卡片 frontmatter 的 `date` 升序取批；`merge` 按事件日期升序应用，晚到的旧事实不会覆盖较新结论。

```sh
node scripts/scribe.mjs next --size 20            # 日常模式加 --today
node scripts/scribe.mjs ack <batchId>
node scripts/scribe.mjs guard projects/demo-backend.md
node scripts/scribe.mjs merge projects/demo-backend.md --updates updates.json
```

## 每卡被带过多少次（召回统计）

派单记账钩子（`remember.mjs`）落事件卡时，顺手把本次召回命中的卡路径写进 `stats/recall-hits.jsonl`，一行一张卡（时间、路径、项目、派单来源）。它是派发链路的「顺手记账」，召回本身仍然只读；写失败只进 `private/hook-error.log`，不影响派单。GUI 的「记忆」页签在项目活页卡片上显示「被带过 N 次」，只读统计文件，仍遵守「打开初载 + 手动刷新」。

## L1 口径（重要）

`events/` **事实只增、元数据可补**：

- 写定后不许改：卡片正文（回执摘要）、frontmatter 的 `project`、`state`、`evidence`；
- 允许日终史官 / 对账补写：`type`、`leftovers`、`verified`。

这不是「只增不改」，元数据可以补，事实不能翻案。

## 生死

- `inbox/` 超过 90 天移入 `inbox/archive/`；
- `projects/` 的 `[done]` 遗留月末下沉到「已归档」段，活页保持 ≤150 行。

## 绝不入库（红线）

密码、token、API key、内网凭据、客户隐私。

命中常见密钥模式的提交会被 `pre-commit` 直接拒绝（见 `scripts/scan-secrets.mjs`）。白名单放 `private/secret-allowlist.txt`，一行一个正则；`private/` 整个目录不入库。

> 隐私提醒：`inbox/` 保存对话与回执原文，可能包含业务细节。**GitHub 远程库务必设为 private（私有）**；密钥扫描只兜常见模式，不能替代人工检查。

## 首次使用

```sh
node scripts/setup.mjs
```

装好 `pre-commit` 钩子，之后每次提交都会先过密钥扫描。

## 查询历史

```sh
node scripts/query.mjs <关键词...> [--project <项目名>] [--limit 5]
```

扫 `events/` + `projects/` + `digest/`，按命中度返回 top 5、文件路径与命中行摘录。只读、无副作用。hub 里对应命令是 `/team/history`。

## 派单自动带记忆（装备表）

两个派发出口（`bin/team-dispatch.mjs` 与 `team.dispatch`）会在简报末尾附一段「【记忆提醒】」：最多 3 张卡、合计 ≤500 字、召回 ≤2 秒，失败或超时静默跳过，不影响派单。召回范围是 `loadouts/` + `decisions/` + `playbooks/` 标题 + 目标项目活页的「坑与注意」+ 最近 7 天 `events/`；`inbox/`（含 drafts）永不召回。

派给**团队**（`team.dispatch` 的 `team` 或 `team-dispatch.mjs --hub <团队>`）时，会按 `team/registry.json` 的 `teams.<团队>.projects` 映射到成员项目，再对每个成员项目做召回：成员项目的装备表、坑卡与决策都会进入候选，团队名本身仍参与匹配。

`loadouts/` 里的 md 按文件名（bot 名或项目名）匹配派单目标，一行一条必带卡：

```md
- `projects/demo-backend.md` — 改后端前必看项目活页的坑与注意
```

装备表优先于关键词命中；没写装备表时，纯靠任务描述关键词命中。召回次序为 **装备表 → 坑与注意 → decisions → events**；坑卡先上，stub/泛泛事件不占位。目标项目之外的活页坑卡也会按关键词门槛参与（跨项目纪律不再丢）。格式见 `loadouts/_TEMPLATE.md`。

## 写时蒸馏（T16）

派单/直聊落账时，`remember.mjs` 用规则把一张卡写成「能直接用的句子」（零 LLM）：

- `task` 取任务包里的自然任务句，跳过「【任务来源】…」等模板头；
- 正文取 worker 汇报的第一句事实；失败卡把 `error` 写进正文，不留空卡；
- frontmatter 多一行 `tags:`（worker 汇报带就收，没带就从任务句/汇报抽 3–5 个关键词兜底）；
- 召回时 `tags` 参与匹配与排序，跨项目只认 tags 明确的场景。

`doctrine.md` 是团队军规（≤500 字）：两个派单出口都会把它注入简报，与【记忆提醒】一起计入 500 字封顶。

## 冷导入历史会话（可选）

```sh
node scripts/import-sessions.mjs --dry-run      # 先看清单
node scripts/import-sessions.mjs                # 确认后全量导入
```

从本机 OpenCode 拉取 hub 与已登记项目目录下的历史会话，用模型提炼成 L1 卡片；幂等，已导入的会跳过。模型默认 `opencode-go/glm-5.3-flash`，可用 `IMPORT_MODEL` 环境变量覆盖。记忆库不在 hub 同级时，用 `--hub <hub 路径>` 或环境变量 `TEAM_MEMORY_HUB` 指定 hub。

## 用 Obsidian 看账

本目录就是普通 Markdown 仓库：用 Obsidian「打开文件夹作为库」即可按 `events/`、`projects/` 浏览，frontmatter 可直接做筛选。`.obsidian/` 已在 `.gitignore` 中，不会入库。

## 目录

```
inbox/        L0 原始回执（archive/ 归档，drafts/ 拍板草稿）
events/       L1 事件卡片
digest/       L2 月度时间线
projects/     L2 项目活页
decisions/    L3 拍板
playbooks/    复盘套路
loadouts/     装备表：派单时必带的卡
stats/        召回统计：recall-hits.jsonl（每卡被带过的记录）
doctrine.md   团队军规（≤500 字，派单固定注入）
private/      本机敏感内容，永不入库
scripts/      remember.mjs / scribe.mjs / query.mjs / import-sessions.mjs / scan-secrets.mjs / setup.mjs
```
