---
description: 立即跑一轮日终史官（整理当天流水与项目活页、起草拍板草稿、补分类，跑完 commit+push）；加 --backfill 一次性消化全部历史卡
agent: scribe
model: opencode-go/glm-5.3-flash
subagent: true
---

执行日终史官任务。参数：`$ARGUMENTS`

- 参数含 `--backfill`：走 backfill 模式——项目活页一次性消化全部 `events/` 卡片（含历史 import 卡），`digest/` 只追加今天的流水，最多补 2 条历史草稿。
- 没有 `--backfill`：走日常模式——只处理 `date` 是今天的卡片。

严格按你的 scribe 定义做四件事（digest、项目活页含双卡去重、`inbox/drafts/` 草稿、`type` 补归类），守住写纪律（`events/`/`inbox/` 正文不改、`decisions/` 不写），最后 `git add` 自己改过的文件、commit（`digest: YYYY-MM-DD`）、`git push origin main`。

跑完按定义末尾的汇报格式回报：模式、卡片数、去重事件数、改动文件、草稿、commit hash、push 状态、数据问题。
