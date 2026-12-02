export interface RecallLimits {
  maxCards: number
  maxChars: number
  timeoutMs: number
}

export interface RecallInput {
  project?: string
  /** 团队派单的成员项目清单（与 project 并列参与装备表 / 坑卡 / 决策 / events 匹配）。 */
  projects?: string[]
  bot?: string
  text?: string
  /** 工具版覆盖预算：maxCards 1–10，maxChars 100–2000；不传用 RECALL_LIMITS。 */
  maxCards?: number
  maxChars?: number
  timeoutMs?: number
  /** true 时在提醒段末尾追加 team-recall 提示行（计入字数封顶）。 */
  hint?: boolean
  /** 默认 off；v1 只留钩子位，不接任何模型。 */
  judge?: string
}

export interface RecallCard {
  path: string
  summary: string
  source: "loadout" | "decision" | "playbook" | "project-pit" | "event" | string
  mandatory: boolean
  score: number
}

export interface RecallResult {
  markdown: string
  header: string
  cards: RecallCard[]
  candidates: number
  elapsedMs: number
  degraded: string[]
  budget: RecallLimits
  judge: string
}

export const RECALL_LIMITS: RecallLimits
export const RECALL_TOOL_LIMITS: RecallLimits
export const RECALL_HINT: string
export const RECALL_HEADER: string
export const RECALL_DEFAULTS: { judge: string }

export function resolveRecallBudget(input?: RecallInput): RecallLimits
export function buildRecallBlock(memDir: string, input?: RecallInput): RecallResult
export function recall(memDir: string, input?: RecallInput): RecallResult
export function judgeCandidates(cards: RecallCard[], ctx?: unknown): RecallCard[]
