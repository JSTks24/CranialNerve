import { describe, expect, it } from 'vitest'
import { buildSnapshotWarnings } from '../src/ui/snapshot-diag'

function diag(overrides: Partial<Parameters<typeof buildSnapshotWarnings>[0]> = {}) {
  return {
    snapshotIndex: 3,
    snapshotCount: 1,
    lastAiIndex: 5,
    criticalWarnings: [],
    ...overrides,
  }
}

describe('buildSnapshotWarnings', () => {
  it('无快照时不警告', () => {
    expect(buildSnapshotWarnings(diag({ snapshotCount: 0 }))).toEqual([])
  })

  it('有 critical 警告时输出回放异常文案（数据真丢失）', () => {
    const out = buildSnapshotWarnings(diag({ criticalWarnings: ['回放 SQL 失败 1 条，当前数据库已回滚到快照状态，请导出快照备份'] }))
    expect(out).toEqual(['数据库回放异常：回放 SQL 失败 1 条，当前数据库已回滚到快照状态，请导出快照备份'])
  })

  it('有 critical 时不再输出未落帧提示（互斥）', () => {
    const out = buildSnapshotWarnings(diag({ criticalWarnings: ['帧数据损坏已跳过'] }))
    expect(out.some((w) => w.includes('无填表落帧'))).toBe(false)
  })

  it('有快照无帧索引时提示未找到快照', () => {
    expect(buildSnapshotWarnings(diag({ snapshotIndex: null }))).toEqual(['未找到数据库快照，表数据可能已随删除消息丢失'])
  })

  it('快照早于最近 AI 消息 → 不警告（after-send 模式未填是常态，填表失败由 toast/中断机制覆盖）', () => {
    expect(buildSnapshotWarnings(diag({ snapshotIndex: 3, lastAiIndex: 5 }))).toEqual([])
  })

  it('快照不早于最近 AI 消息 → 不警告', () => {
    expect(buildSnapshotWarnings(diag({ snapshotIndex: 5, lastAiIndex: 5 }))).toEqual([])
  })

  it('全部为 null → 不警告', () => {
    expect(buildSnapshotWarnings(diag({ snapshotIndex: null, lastAiIndex: null, criticalWarnings: [] }))).toEqual([])
  })
})
