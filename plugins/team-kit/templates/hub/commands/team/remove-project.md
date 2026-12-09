---
description: 从团队移除一个子项目（清 registry，目录默认保留）
---

先加载 team-ops skill，按其「移除项目」清单执行。目标项目名：$ARGUMENTS

- 用 team_registry 工具（action=remove）清除登记
- 删除目录前必须用 question 工具征得用户确认，默认保留
- 汇报：registry 变更前后对比、目录处置结果
