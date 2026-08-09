import { describe, expect, it, vi } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import { CranialNerveSession } from '../src/core/session'
import type { CranialNerveSession as SessionType } from '../src/core/session'

describe('core 未就绪时读接口返回空态（H9 修复）', () => {
  it('listTables 在 core 未就绪时返回 [] 不抛', () => {
    const session = { core: { isReady: false } } as unknown as SessionType
    expect(CranialNerveSession.prototype.listTables.call(session)).toEqual([])
  })

  it('getTableData 在 core 未就绪时返回 [] 不抛', () => {
    const session = { core: { isReady: false } } as unknown as SessionType
    expect(CranialNerveSession.prototype.getTableData.call(session, 't')).toEqual([])
  })

  it('getTableRowsWithRowid 在 core 未就绪时返回 [] 不抛', () => {
    const session = { core: { isReady: false } } as unknown as SessionType
    expect(CranialNerveSession.prototype.getTableRowsWithRowid.call(session, 't')).toEqual([])
  })

  it('core 就绪后正常返回数据', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (v TEXT)')
    const session = { core } as unknown as SessionType
    expect(CranialNerveSession.prototype.listTables.call(session)).toEqual(['t'])
    core.dispose()
  })
})

describe('updateCell 返回是否命中行（M3 修复）', () => {
  it('rowid 存在返回 true', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (v TEXT)')
    core.run("INSERT INTO t VALUES ('a')")
    const session = {
      core,
      appendManualLog: vi.fn(),
    } as unknown as SessionType
    const ok = CranialNerveSession.prototype.updateCell.call(session, 't', 1, 'v', 'b')
    expect(ok).toBe(true)
    const rows = core.exec('SELECT v FROM t')
    expect(rows[0]!.rows[0]!.v).toBe('b')
    core.dispose()
  })

  it('rowid 不存在返回 false 且不抛', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (v TEXT)')
    core.run("INSERT INTO t VALUES ('a')")
    const session = {
      core,
      appendManualLog: vi.fn(),
    } as unknown as SessionType
    const ok = CranialNerveSession.prototype.updateCell.call(session, 't', 999, 'v', 'b')
    expect(ok).toBe(false)
    const rows = core.exec('SELECT v FROM t')
    expect(rows[0]!.rows[0]!.v).toBe('a')
    core.dispose()
  })
})
