export function runsPath(hubDir: string): string
export function appendRunRecord(hubDir: string, rec: Record<string, unknown>): Promise<void>
export function readRunRecords(hubDir: string, limit?: number): Promise<Record<string, any>[]>
export const MAX_BYTES: number
export const MAX_ERROR_CHARS: number
