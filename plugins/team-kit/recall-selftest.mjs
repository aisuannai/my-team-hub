#!/usr/bin/env node
/**
 * recall-selftest.mjs — 装备式召回 v1 三场景 + 封顶自测（零依赖，只读真库）
 *
 * 用法：node plugins/team-kit/recall-selftest.mjs [--memory <记忆库路径>]
 *
 * 场景 1：demo-backend + 端口/进程相关的活 → 命中活页「坑与注意」
 * 场景 2：demo-frontend + 完全不相干的活     → 无提醒段
 * 场景 3：装备表给 hub 写必带             → 任务无关也带上
 * 场景 4：装备表 6 条 + 超长路径            → 3 张 / 500 字封顶降级
 * 场景 5：团队名 + 成员项目清单             → 成员装备表 / 坑卡能带上（v2-A3）
 * 场景 6：跨周历史回补                       → 7 天外的旧卡也能召回，近期卡仍优先
 * 场景 7：小模型重排 / 失败降级               → judgeFn 生效；抛错回退关键词原序
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildRecallBlock, buildRecallBlockAsync } from "./src/recall.mjs"

const HUB = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

function parseArgs(argv) {
  const out = { memory: resolve(HUB, "..", "..", "my-team-memory") }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--memory") {
      out.memory = resolve(String(argv[i + 1] || ""))
      i += 1
    }
  }
  return out
}

function copyMemory(src) {
  const dir = mkdtempSync(join(tmpdir(), "recall-selftest-"))
  cpSync(src, dir, {
    recursive: true,
    filter: (p) => !/[\\/](\.git|private|\.obsidian)([\\/]|$)/.test(p),
  })
  return dir
}

function printResult(label, r, checks) {
  console.log(`\n== ${label} ==`)
  if (r.cards.length) {
    for (const c of r.cards) {
      console.log(`  命中卡: [${c.source}${c.mandatory ? "/必带" : ""}] ${c.path}`)
      console.log(`          摘要: ${c.summary}`)
    }
  } else {
    console.log("  命中卡: （无）")
  }
  console.log(`  候选数: ${r.candidates}  耗时: ${r.elapsedMs}ms  降级: ${r.degraded.join(", ") || "无"}`)
  console.log("  简报片段:")
  console.log(r.markdown ? r.markdown.split("\n").map((l) => `    ${l}`).join("\n") : "    （空）")
  const fails = checks(r)
  console.log(`  断言: ${fails.length ? `FAIL — ${fails.join("; ")}` : "PASS"}`)
  return fails.length === 0
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!existsSync(join(args.memory, "projects"))) {
    console.error(`记忆库不存在或不完整：${args.memory}`)
    process.exit(1)
  }
  const results = []

  // 场景 1：相关坑命中
  {
    const r = buildRecallBlock(args.memory, {
      project: "demo-backend",
      bot: "worker",
      text: "查一下 3000 端口被哪个 node 进程占了，重启 demo-backend 服务并确认 /health 正常",
    })
    results.push(
      printResult("场景 1 · demo-backend 端口/进程", r, (x) => {
        const fails = []
        if (!x.markdown) fails.push("没有生成提醒段")
        if (!x.cards.some((c) => c.path === "projects/demo-backend.md")) fails.push("未命中 demo-backend 活页")
        if (!x.cards.some((c) => /端口|进程/.test(c.summary))) fails.push("命中卡摘要里没有端口/进程")
        return fails
      }),
    )
  }

  // 场景 2：不相干 → 不硬塞
  {
    const r = buildRecallBlock(args.memory, {
      project: "demo-frontend",
      bot: "worker",
      text: "把 README 里的错别字改一下，不要动代码",
    })
    results.push(
      printResult("场景 2 · demo-frontend 无关任务", r, (x) => {
        const fails = []
        if (x.markdown) fails.push("本应无提醒段，却生成了")
        if (x.cards.length) fails.push(`本应 0 张卡，实际 ${x.cards.length}`)
        return fails
      }),
    )
  }

  // 场景 3：装备表必带（临时副本里加 hub.md，不碰真库）
  {
    const tmp = copyMemory(args.memory)
    mkdirSync(join(tmp, "loadouts"), { recursive: true })
    writeFileSync(
      join(tmp, "loadouts", "hub.md"),
      [
        "---",
        "type: loadout",
        "projects: [hub]",
        "---",
        "# 装备表 · hub",
        "",
        "- `projects/hub.md` — hub 项目活页必带",
        "",
      ].join("\n"),
      "utf8",
    )
    const r = buildRecallBlock(tmp, {
      project: "hub",
      bot: "worker",
      text: "把 README 里的错别字改一下",
    })
    results.push(
      printResult("场景 3 · hub 装备表必带", r, (x) => {
        const fails = []
        if (!x.markdown) fails.push("没有生成提醒段")
        const card = x.cards.find((c) => c.path === "projects/hub.md")
        if (!card) fails.push("未带上装备表指定的 projects/hub.md")
        else if (!card.mandatory) fails.push("该卡未标记为必带")
        return fails
      }),
    )
    rmSync(tmp, { recursive: true, force: true })
  }

  // 场景 4：封顶（6 条装备 + 两条超长路径）
  {
    const tmp = copyMemory(args.memory)
    mkdirSync(join(tmp, "loadouts"), { recursive: true })
    const longRel = (tag) =>
      join("decisions", tag.repeat(70), tag.repeat(70), `${tag.repeat(70)}.md`).replace(/\\/g, "/")
    const longA = longRel("a")
    const longB = longRel("b")
    for (const rel of [longA, longB]) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true })
      writeFileSync(
        join(tmp, rel),
        `---\ntitle: 超长路径卡 ${rel.includes("a") ? "A" : "B"}\ndate: 2026-12-03\n---\n\n# 超长路径卡\n\n- 用于验证字数封顶。\n`,
        "utf8",
      )
    }
    const entries = [
      longA,
      longB,
      "projects/hub.md",
      "projects/demo-backend.md",
      "projects/demo-frontend.md",
      "projects/pi-study.md",
    ].map((p) => `- \`${p}\` — 封顶测试`)
    writeFileSync(
      join(tmp, "loadouts", "worker.md"),
      ["---", "type: loadout", "bots: [worker]", "---", "# 装备表 · worker", "", ...entries, ""].join("\n"),
      "utf8",
    )
    const r = buildRecallBlock(tmp, { project: "hub", bot: "worker", text: "随便干点活" })
    results.push(
      printResult("场景 4 · 三重封顶", r, (x) => {
        const fails = []
        if (x.cards.length > 3) fails.push(`超过 3 张卡：${x.cards.length}`)
        if (x.markdown.length > 500) fails.push(`超过 500 字：${x.markdown.length}`)
        if (!x.degraded.includes("cards:3")) fails.push("未记录 cards:3 降级")
        if (!x.degraded.some((d) => d.startsWith("chars:"))) fails.push("未记录字数降级")
        return fails
      }),
    )
    rmSync(tmp, { recursive: true, force: true })
  }

  // 场景 5：团队名 → 成员项目映射（v2-A3）
  {
    const text = "3000 端口被其他会话残留的 node 进程占用，先按 PID 精确清理再重启，确认 /health 正常"
    const before = buildRecallBlock(args.memory, {
      project: "fullstack",
      bot: "team/fullstack",
      text,
    })
    const r = buildRecallBlock(args.memory, {
      project: "fullstack",
      projects: ["demo-backend", "demo-frontend"],
      bot: "team/fullstack",
      text,
    })
    results.push(
      printResult("场景 5 · 团队名映射成员项目", r, (x) => {
        const fails = []
        if (!x.markdown) fails.push("团队派单没有生成提醒段")
        if (!x.cards.some((c) => c.source === "loadout" && c.path === "projects/demo-backend.md"))
          fails.push("未带成员项目装备表")
        if (!x.cards.some((c) => c.source === "project-pit" && c.path === "projects/demo-backend.md"))
          fails.push("未带成员项目坑卡")
        if (before.cards.some((c) => c.source === "loadout" && c.path === "projects/demo-backend.md"))
          fails.push("未传成员项目时不应带成员装备表（映射未生效）")
        return fails
      }),
    )
  }

  // 场景 6：历史回退 —— 最近 7 天没有命中时，跨周的旧卡仍能被召回，且排在近期卡之后
  {
    const tmp = mkdtempSync(join(tmpdir(), "recall-history-"))
    mkdirSync(join(tmp, "events"), { recursive: true })
    mkdirSync(join(tmp, "projects"), { recursive: true })
    const pad = (n) => String(n).padStart(2, "0")
    const d = new Date()
    const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    writeFileSync(
      join(tmp, "events", "2020-01-01-old.md"),
      `---\nid: old\ndate: 2020-01-01 10:00\nproject: patrol\ntask: "老账单：打包失败的旧结论"\nstate: succeeded\n---\n旧卡正文\n`,
      "utf8",
    )
    writeFileSync(
      join(tmp, "events", `${today}-new.md`),
      `---\nid: new\ndate: ${today} 10:00\nproject: patrol\ntask: "今天：打包失败的新结论"\nstate: succeeded\n---\n新卡正文\n`,
      "utf8",
    )
    const r = buildRecallBlock(tmp, { project: "patrol", text: "打包失败", maxCards: 3 })
    results.push(
      printResult("场景 6 · 跨周历史回退", r, (x) => {
        const fails = []
        if (!x.cards.some((c) => c.source === "event-history" && /2020-01-01/.test(c.path)))
          fails.push("旧卡未被历史回退召回")
        if (x.cards[0]?.source !== "event") fails.push(`近期卡未排在首位：${x.cards[0]?.source}`)
        return fails
      }),
    )
    rmSync(tmp, { recursive: true, force: true })
  }

  // 场景 7：小模型重排 —— 注入 judgeFn 后按返回顺序生效；judge 抛错则降级为关键词原序
  {
    const input = { project: "patrol", text: "打包失败", maxCards: 3, judge: "http" }
    const base = await buildRecallBlockAsync(args.memory, input)
    const ordered = await buildRecallBlockAsync(args.memory, {
      ...input,
      judgeFn: async (cards) => [...cards].reverse(),
    })
    const failed = await buildRecallBlockAsync(args.memory, {
      ...input,
      judgeFn: async () => {
        throw new Error("judge down")
      },
    })
    results.push(
      printResult("场景 7 · 小模型重排 / 失败降级", ordered, (x) => {
        const fails = []
        if (!x.cards.length) fails.push("没有候选卡")
        if (base.cards.length && x.cards.map((c) => c.path).join("|") === base.cards.map((c) => c.path).join("|"))
          fails.push("重排顺序未生效")
        if (failed.degraded.includes("judge:error") === false) fails.push("judge 失败未记降级")
        if (failed.cards.map((c) => c.path).join("|") !== base.cards.map((c) => c.path).join("|"))
          fails.push("judge 失败后未回到关键词原序")
        return fails
      }),
    )
  }

  const ok = results.every(Boolean)
  console.log(`\n总计: ${results.filter(Boolean).length}/${results.length} 场景通过`)
  process.exit(ok ? 0 : 1)
}

await main()
