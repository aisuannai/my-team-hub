---
description: 查团队历史记忆：按关键词检索 events/projects/digest，top 5 + 路径 + 命中摘录（只读、零 token）
---

参数：`$ARGUMENTS`（关键词，空格分隔；可加 `--project <项目名>`）

执行步骤：

1. 从 hub `.opencode/opencode.json` 的 `options.memory.dir` 读出记忆库路径；没有配置就提示先跑 `node bin/team-init-memory.mjs` 并在配置里填 `options.memory`，到此为止。
2. 跑只读检索（不要派 worker，不要用 subagent 翻库）：

   ```
   node "<记忆库路径>/scripts/query.mjs" $ARGUMENTS
   ```

   记忆库脚本尚未更新（缺 `query.mjs`）时，改跑 hub 模板版：

   ```
   node team/templates/memory/scripts/query.mjs $ARGUMENTS --root "<记忆库路径>"
   ```

3. 把 top 5 命中卡按「日期 · 项目 · 任务 · 状态」列成表，摘录关键结论与遗留；需要细节时再读命中的 `events/*.md` 原文。
4. 明确区分「记忆库里的历史记录」和「当前实际状态」：记忆是当时的事实，可能已过时；要最新状态仍需派单核验。

铁律：

- 只读，不写卡片、不提交 git
- **不派 worker 翻记忆库**：query 是脚本，零 token；派单翻库既慢又贵
- 没有命中就如实说没有，不臆造历史
