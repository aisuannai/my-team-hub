export interface RecallLimits {
  maxCards: number
  maxChars: number
  timeoutMs: number
}

export interface RecallInput {
  project?: string
  bot?: string
  text?: string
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
export const RECALL_HEADER: string
export const RECALL_DEFAULTS: { judge: string }

export function buildRecallBlock(memDir: string, input?: RecallInput): RecallResult
export function recall(memDir: string, input?: RecallInput): RecallResult
export function judgeCandidates(cards: RecallCard[], ctx?: unknown): RecallCard[]
