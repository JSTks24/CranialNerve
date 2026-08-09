export interface SnapshotDiag {
  snapshotIndex: number | null
  snapshotCount: number
  lastAiIndex: number | null
  criticalWarnings: string[]
}

export function buildSnapshotWarnings(diag: SnapshotDiag): string[] {
  const out: string[] = []
  if (diag.snapshotCount === 0) {
    return out
  }
  if (diag.criticalWarnings.length > 0) {
    for (const w of diag.criticalWarnings) {
      out.push(`数据库回放异常：${w}`)
    }
    return out
  }
  if (diag.snapshotIndex == null && diag.lastAiIndex != null) {
    out.push('未找到数据库快照，表数据可能已随删除消息丢失')
    return out
  }
  return out
}
