export function stripJsonc(text: string): string
export function readProjectConfig(dir: string):
  | { ok: true; value: any; file: string }
  | { ok: false; error: string; file: string }
export function readProjectModel(dir: string):
  | { ok: true; model: string; file: string }
  | { ok: false; error: string; file: string }
export function normalizeModel(v: unknown): string
export function parseModelRef(value?: string | null):
  | { providerID: string; id: string; variant?: string }
  | undefined
export function resolveModel(opts: {
  mode: "project" | "team"
  projectDir: string
  hubDir: string
  registryModel?: string | null
  override?: string | null
}): { model: string; source: string; file: string; error?: string }
