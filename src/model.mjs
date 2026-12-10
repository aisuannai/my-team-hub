// 模型解析（零依赖、纯函数）：CLI `bin/team-dispatch.mjs` 与插件 `team.dispatch` 共用。
//
// 优先级（两处必须完全一致，否则同一项目会出现 GUI/CLI/插件各用各的模型）：
//   任务参数 override
//   > registry 的 projects.<项目>.model / teams.<团队>.model（GUI 里选的 hub 选定值）
//   > 项目 `.opencode` 配置的 model（团队模式读 hub 配置）——项目的默认值
//   > 都没有 → 空字符串，调用方直接报错，不回落免费默认模型。
//
// 这里只做解析，不打印、不 process.exit：报错文案由调用方决定。
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

/** 去掉 JSONC 的注释与尾逗号；只在字符串外生效，避免误伤 URL / 正则。 */
export function stripJsonc(text) {
  let out = ""
  let i = 0
  let inString = false
  let escaped = false
  let inLine = false
  let inBlock = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLine) {
      if (ch === "\n") {
        inLine = false
        out += ch
      }
      i += 1
      continue
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      inLine = true
      i += 2
      continue
    }
    if (ch === "/" && next === "*") {
      inBlock = true
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out.replace(/,\s*([}\]])/g, "$1")
}

/** 读项目配置（JSON/JSONC 都认）。没有配置文件 = 空配置，不算错误。 */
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
  return { ok: true, value: {}, file: "" }
}

/** 只取配置里的 model 字段，归一化成 provider/model[#variant]。 */
export function readProjectModel(dir) {
  const r = readProjectConfig(dir)
  if (!r.ok) return r
  return { ok: true, model: normalizeModel(r.value?.model), file: r.file }
}

/** 模型字段既可能是字符串，也可能是 { providerID, model/id, variant } 对象。 */
export function normalizeModel(v) {
  if (typeof v === "string") return v.trim()
  if (v && typeof v === "object") {
    const base = [v.providerID, v.model ?? v.id].filter(Boolean).join("/")
    const variant =
      typeof v.variant === "string" && v.variant && v.variant !== "default" ? `#${v.variant}` : ""
    return base ? base + variant : ""
  }
  return ""
}

/** "provider/model[#variant]" → 会话 API 需要的模型引用对象。 */
export function parseModelRef(value) {
  if (!value) return undefined
  const [base, variant] = String(value).split("#")
  const slash = base.indexOf("/")
  if (slash <= 0 || slash === base.length - 1) return undefined
  return {
    providerID: base.slice(0, slash),
    id: base.slice(slash + 1),
    ...(variant && variant !== "default" ? { variant } : {}),
  }
}

/**
 * 统一解析入口。返回 { model, source, file, error? }。
 * mode=team 时读 hub 目录的配置，mode=project 时读项目目录的配置。
 * hub 选定值（registry）优先；没有才回落到项目/hub 配置里的默认值。
 */
export function resolveModel({ mode, projectDir, hubDir, registryModel, override }) {
  const o = String(override || "").trim()
  if (o) return { model: o, source: "任务参数", file: "" }

  const reg = normalizeModel(registryModel)
  if (reg) return { model: reg, source: "registry", file: "" }

  const dir = mode === "team" ? hubDir : projectDir
  const cfg = readProjectModel(dir)
  if (!cfg.ok) return { model: "", source: "配置解析失败", file: cfg.file, error: cfg.error }
  if (cfg.model) {
    return { model: cfg.model, source: mode === "team" ? "hub 配置" : "项目配置", file: cfg.file }
  }
  return { model: "", source: "无", file: "" }
}
