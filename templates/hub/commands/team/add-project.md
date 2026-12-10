---
description: 接入一个新子项目到团队（模板生成配置、登记 registry、跑隔离探测）
---

先加载 team-ops skill，然后严格按其「接入新项目」清单执行。目标项目路径：$ARGUMENTS

补充要求：
- 模板占位符全部替换，不留 {{...}} 残留
- 生成配置后必须实际验收（mcp list + 隔离探测），把输出摘要放进汇报
- 汇报格式：生成的文件清单 / registry 变更（team_registry 工具返回）/ 探测结果 / 遗留问题
