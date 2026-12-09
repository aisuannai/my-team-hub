---
description: 管理某个子项目的 skill / MCP / agent / 权限配置
---

先加载 team-ops skill，按其「管理子项目 skill/MCP」清单执行。参数：$ARGUMENTS（格式：<项目名> [skill|mcp|agent|permission] [具体内容]）

铁律提醒：新增 MCP 必须 pin 版本号；改动后必须在该项目目录跑 opencode mcp list 验证；registry 的 notes 字段用 team_registry 工具同步更新。

汇报：改动 diff 摘要 / 验证输出 / 是否需要用户注意的事项。
