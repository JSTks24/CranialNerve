import { describe, expect, it, vi } from 'vitest'
import type { TableDef } from '../src/shared/types/table'
import { createRuntimeWorldbookController } from '../src/core/worldbook/runtime-worldbook'
import { computeTableFingerprint, keywordsFieldName } from '../src/core/keyword-cache'

const T1_DEF: TableDef = {
  name: 't1',
  displayName: '测试表',
  columns: [
    { name: 'name', displayName: '姓名', type: 'TEXT', constraints: { primaryKey: true } },
    { name: 'desc', displayName: '描述', type: 'TEXT' }
  ],
  exportConfig: {
    enabled: true,
    entryType: 'keyword',
    keywordMode: 'ai_prompt',
    keywordColumn: ''
  }
}

const T1_COLUMNS = ['__rowid__', 'name', 'desc']

function makeChat(n: number) {
  const messages: Array<{ extra?: Record<string, unknown>; mes?: string }> = []
  for (let i = 0; i < n; i++) {
    messages.push({ mes: `m${i}` })
  }
  return {
    messages,
    chat: {
      getChat: () => messages,
      readMessageExtra: (id: number, key: string) => messages[id]?.extra?.[key],
      writeMessageExtra: (id: number, key: string, value: unknown) => {
        if (id < 0 || id >= messages.length) {
          throw new Error(`message ${id} not found`)
        }
        if (!messages[id]!.extra) {
          messages[id]!.extra = {}
        }
        messages[id]!.extra![key] = value
      }
    }
  }
}

function makeSession(
  rows: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {}
) {
  const { chat, messages } = makeChat(1)
  const session = {
    getChatToken: () => 'token1',
    chat,
    event: {
      on: vi.fn(),
      off: vi.fn()
    },
    isChatActive: vi.fn(() => true),
    getChronicleTableDef: () => ({ name: 'cn_chronicle', columns: [] }),
    listTables: vi.fn(() => ['t1']),
    getTableRowsWithRowid: vi.fn(() => [{ columns: T1_COLUMNS, rows }]),
    getTableDef: vi.fn(() => T1_DEF),
    generateKeywordsForRows: vi.fn(async () => rows.map((r) => [`${String(r.name)}key`])),
    getTaskAbortSignal: vi.fn(() => undefined),
    ...overrides
  }
  return { session, messages }
}

function getEntries(
  session: ReturnType<typeof makeSession>['session'],
  controller: ReturnType<typeof createRuntimeWorldbookController>
) {
  return controller.build(session as never)
}

function writeCache(messages: Array<{ extra?: Record<string, unknown> }>, rows: Array<Record<string, unknown>>) {
  const rowsMap: Record<string, { k: string[]; f: string; id?: string }> = {}
  for (const row of rows) {
    rowsMap[String(row.__rowid__)] = {
      k: [`${String(row.name)}key`],
      f: `fp-${String(row.name)}`,
      id: String(row.name)
    }
  }
  messages[0]!.extra = {
    [keywordsFieldName('t1')]: JSON.stringify({ v: 1, tf: computeTableFingerprint(T1_DEF, T1_COLUMNS), rows: rowsMap })
  }
}

describe('controller.build ai_prompt 关键词缓存', () => {
  it('首次 build:调 AI 恰一次并写缓存', async () => {
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession(rows)
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
    expect(messages[0]!.extra![keywordsFieldName('t1')]).toBeTruthy()
    expect(entries).toHaveLength(2)
  })

  it('二次 build 同数据:零 AI 调用且条目正常', async () => {
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession(rows)
    writeCache(messages, rows)
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(session.generateKeywordsForRows).not.toHaveBeenCalled()
    expect(entries).toHaveLength(2)
    expect(entries.some((e) => e.key.includes('甲key'))).toBe(true)
  })

  it('删除一行:零 AI 调用', async () => {
    const cachedRows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession([{ __rowid__: 1, name: '甲', desc: 'd1' }])
    writeCache(messages, cachedRows)
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(session.generateKeywordsForRows).not.toHaveBeenCalled()
    expect(entries).toHaveLength(1)
  })

  it('编辑一行内容但 id 不变:零 AI 调用', async () => {
    const cachedRows = [{ __rowid__: 1, name: '甲', desc: '旧描述' }]
    const { session, messages } = makeSession([{ __rowid__: 1, name: '甲', desc: '新描述' }])
    writeCache(messages, cachedRows)
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(session.generateKeywordsForRows).not.toHaveBeenCalled()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['甲key'])
  })

  it('插入一行:恰一次 AI 调用且缓存全量覆盖', async () => {
    const cachedRows = [{ __rowid__: 1, name: '甲', desc: 'd1' }]
    const { session, messages } = makeSession([
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ])
    writeCache(messages, cachedRows)
    const controller = createRuntimeWorldbookController()
    await getEntries(session, controller)
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
    const cache = JSON.parse(messages[0]!.extra![keywordsFieldName('t1')] as string)
    expect(Object.keys(cache.rows)).toHaveLength(2)
  })

  it('rowid 复用但 id 不同:判缺并重生成', async () => {
    const cachedRows = [{ __rowid__: 1, name: '甲', desc: 'd1' }]
    const { session, messages } = makeSession([{ __rowid__: 1, name: '丙', desc: 'd3' }])
    writeCache(messages, cachedRows)
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['丙key'])
  })

  it('表指纹变化(提示词改了):重新生成', async () => {
    const rows = [{ __rowid__: 1, name: '甲', desc: 'd1' }]
    const { session, messages } = makeSession(rows)
    messages[0]!.extra = {
      [keywordsFieldName('t1')]: JSON.stringify({
        v: 1,
        tf: 'old-fp',
        rows: { 1: { k: ['甲key'], f: 'x', id: '甲' } }
      })
    }
    const controller = createRuntimeWorldbookController()
    await getEntries(session, controller)
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
  })

  it('AI 失败:降级复用匹配行缓存,不 throw,无缓存行走空', async () => {
    const cachedRows = [{ __rowid__: 1, name: '甲', desc: 'd1' }]
    const { session, messages } = makeSession([
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ])
    writeCache(messages, cachedRows)
    session.generateKeywordsForRows = vi.fn(async () => {
      throw new Error('boom')
    })
    const controller = createRuntimeWorldbookController()
    await expect(getEntries(session, controller)).resolves.not.toThrow()
    const entries = controller.getEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['甲key'])
  })

  it('AI 输出空关键词行:照常缓存,但不出世界书条目', async () => {
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession(rows, {
      generateKeywordsForRows: vi.fn(async () => [['甲key'], []])
    })
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(entries).toHaveLength(1)
    const cache = JSON.parse(messages[0]!.extra![keywordsFieldName('t1')] as string)
    expect(cache.rows['2'].k).toEqual([])
  })

  it('AI 返回全空关键词:整表降级为常量条目且不写缓存', async () => {
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession(rows, {
      generateKeywordsForRows: vi.fn(async () => [[], []])
    })
    const controller = createRuntimeWorldbookController()
    const entries = await getEntries(session, controller)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.constant).toBe(true)
    expect(entries[0]!.key).toEqual(['t1'])
    expect(messages[0]!.extra?.[keywordsFieldName('t1')]).toBeUndefined()
  })

  it('AI 抛错且无有效缓存:整表降级为常量条目', async () => {
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const { session, messages } = makeSession(rows, {
      generateKeywordsForRows: vi.fn(async () => {
        throw new Error('boom')
      })
    })
    const controller = createRuntimeWorldbookController()
    await expect(getEntries(session, controller)).resolves.not.toThrow()
    const entries = controller.getEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.constant).toBe(true)
    expect(entries[0]!.key).toEqual(['t1'])
    expect(messages[0]!.extra?.[keywordsFieldName('t1')]).toBeUndefined()
  })
})
