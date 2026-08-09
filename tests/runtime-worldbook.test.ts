import { describe, expect, it, vi } from 'vitest'
import type { TableDef } from '../src/shared/types/table'
import {
  composeTableEntries,
  computeRowKeysList,
  computeRuntimeFingerprint,
  createRuntimeWorldbookController,
  CN_ENTRY_UID_BASE,
  CN_ENTRY_COMMENT
} from '../src/core/worldbook/runtime-worldbook'
import { keywordsFieldName, computeTableFingerprint } from '../src/core/keyword-cache'

function makeSession(overrides: Record<string, unknown> = {}) {
  const messages: Array<{ extra?: Record<string, unknown>; mes?: string }> = [{ mes: 'm0' }]
  const chat = {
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
  const session = {
    getChatToken: () => 'token1',
    chat,
    event: {
      on: vi.fn(),
      off: vi.fn()
    },
    isChatActive: vi.fn(() => true),
    listTables: vi.fn(() => ['t1']),
    getTableRowsWithRowid: vi.fn(() => [
      {
        columns: ['__rowid__', 'name', 'desc'],
        rows: [
          { __rowid__: 1, name: '甲', desc: 'd1' },
          { __rowid__: 2, name: '乙', desc: 'd2' }
        ]
      }
    ]),
    getTableDef: vi.fn(() => ({
      name: 't1',
      exportConfig: {
        enabled: true,
        entryType: 'keyword',
        keywordMode: 'custom',
        keywordColumn: 'name'
      }
    })),
    generateKeywordsForRows: vi.fn(async () => [['甲key'], ['乙key']]),
    getChronicleTableDef: () => ({ name: 'cn_chronicle', columns: [] }),
    getTaskAbortSignal: vi.fn(() => undefined),
    getConfig: () => ({ recallEnabled: true }),
    ...overrides
  }
  return { session, messages }
}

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

describe('composeTableEntries constant', () => {
  it('整表一个常量条目，key=表名，position/role/depth/order 按 entryPlacement', () => {
    const source = {
      tableName: 't1',
      columns: ['__rowid__', 'name'],
      rows: [{ __rowid__: 1, name: '甲' }],
      def: {
        name: 't1',
        exportConfig: {
          enabled: true,
          entryType: 'constant',
          entryPlacement: { position: 'at_depth_as_user', depth: 3, order: 10000 }
        }
      } as unknown as TableDef
    }
    const entries = composeTableEntries(source, null, CN_ENTRY_UID_BASE, false)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['t1'])
    expect(entries[0]!.constant).toBe(true)
    expect(entries[0]!.selective).toBe(false)
    expect(entries[0]!.position).toBe(4)
    expect(entries[0]!.role).toBe(1)
    expect(entries[0]!.depth).toBe(3)
    expect(entries[0]!.order).toBe(10000)
    expect(entries[0]!.uid).toBe(CN_ENTRY_UID_BASE)
    expect(entries[0]!.displayIndex).toBe(CN_ENTRY_UID_BASE)
    expect(entries[0]!.comment).toBe(CN_ENTRY_COMMENT)
  })

  it('before_character_definition -> position=0，after -> position=1', () => {
    const source = {
      tableName: 't1',
      columns: ['a'],
      rows: [{ a: 'x' }],
      def: {
        name: 't1',
        exportConfig: {
          enabled: true,
          entryType: 'constant',
          entryPlacement: { position: 'before_character_definition', depth: 0, order: 1 }
        }
      } as unknown as TableDef
    }
    const before = composeTableEntries(source, null, CN_ENTRY_UID_BASE, false)
    expect(before[0]!.position).toBe(0)
    expect(before[0]!.role).toBe(0)
    const after = composeTableEntries(
      { ...source, def: { ...source.def, exportConfig: { ...source.def.exportConfig!, entryPlacement: { position: 'after_character_definition', depth: 0, order: 1 } } } },
      null,
      CN_ENTRY_UID_BASE,
      false
    )
    expect(after[0]!.position).toBe(1)
  })

  it('markdown 表头渲染且不含 __rowid__', () => {
    const source = {
      tableName: 't1',
      columns: ['__rowid__', 'name', 'desc'],
      rows: [{ __rowid__: 1, name: '甲', desc: 'd1' }],
      def: { name: 't1', exportConfig: { enabled: true, entryType: 'constant' } } as unknown as TableDef
    }
    const entries = composeTableEntries(source, null, CN_ENTRY_UID_BASE, false)
    expect(entries[0]!.content).toContain('# t1')
    expect(entries[0]!.content).toContain('| name | desc |')
    expect(entries[0]!.content).not.toContain('__rowid__')
  })
})

describe('composeTableEntries keyword custom', () => {
  const source = {
    tableName: 't1',
    columns: ['__rowid__', 'name', 'desc'],
    rows: [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙, 乙二', desc: 'd2' }
    ],
    def: {
      name: 't1',
      exportConfig: {
        enabled: true,
        entryType: 'keyword',
        keywordMode: 'custom',
        keywordColumn: 'name',
        entryPlacement: { position: 'at_depth_as_system', depth: 2, order: 10000 }
      }
    } as unknown as TableDef
  }

  it('每行一个条目，key 逗号拆分 trim，空 key 行跳过', () => {
    const entries = composeTableEntries(source, [['甲'], ['乙', '乙二'], []], CN_ENTRY_UID_BASE, false)
    expect(entries).toHaveLength(2)
    expect(entries[0]!.key).toEqual(['甲'])
    expect(entries[1]!.key).toEqual(['乙', '乙二'])
    expect(entries[1]!.order).toBe(10001)
    expect(entries[0]!.uid).toBe(CN_ENTRY_UID_BASE)
    expect(entries[1]!.uid).toBe(CN_ENTRY_UID_BASE + 1)
  })

  it('全空 keys 时不产生条目（不降级）', () => {
    const entries = composeTableEntries(source, [[], []], CN_ENTRY_UID_BASE, false)
    expect(entries).toHaveLength(0)
  })
})

describe('composeTableEntries chronicle', () => {
  it('每行条目 key=key 列、keysecondary=[summary,importantWord]、content=行 JSON（无 __rowid__）', () => {
    const source = {
      tableName: 'cn_chronicle',
      columns: ['__rowid__', 'key', 'chronicle_text', 'important_word'],
      rows: [
        { __rowid__: 1, key: 'CN0001', chronicle_text: '第一段纪要', important_word: '咖啡馆' },
        { __rowid__: 2, key: 'CN0002', chronicle_text: '第二段纪要', important_word: '' }
      ],
      def: null
    }
    const entries = composeTableEntries(source, null, CN_ENTRY_UID_BASE, true)
    expect(entries).toHaveLength(2)
    expect(entries[0]!.key).toEqual(['CN0001'])
    expect(entries[0]!.keysecondary).toEqual(['第一段纪要'])
    expect(entries[1]!.keysecondary).toEqual(['第二段纪要'])
    const content = JSON.parse(entries[0]!.content) as Record<string, unknown>
    expect(content.chronicle_text).toBe('第一段纪要')
    expect(content.__rowid__).toBeUndefined()
    expect(content.relative_time).toBeUndefined()
    expect(entries[0]!.order).toBe(99987)
    expect(entries[1]!.order).toBe(99988)
    expect(entries[0]!.depth).toBe(9999)
    expect(entries[0]!.constant).toBe(false)
  })

  it('传 refTime 时 content 含 relative_time 档位文案', () => {
    const source = {
      tableName: 'cn_chronicle',
      columns: ['__rowid__', 'key', 'time_start', 'time_end', 'chronicle_text'],
      rows: [
        { __rowid__: 1, key: 'CN0001', time_start: '2024-03-15T09:30', time_end: '', chronicle_text: '第一段纪要' },
        { __rowid__: 2, key: 'CN0002', time_start: '2024-03-15T10:00', time_end: '', chronicle_text: '第二段纪要' }
      ],
      def: null
    }
    const entries = composeTableEntries(source, null, CN_ENTRY_UID_BASE, true, '2024-03-15T10:30', 'token1')
    const c1 = JSON.parse(entries[0]!.content) as Record<string, unknown>
    const c2 = JSON.parse(entries[1]!.content) as Record<string, unknown>
    expect(c1.relative_time).toBe('1小时前')
    expect(c2.relative_time).toBe('30分钟前')
  })

  it('行无时间列时省略 relative_time，不插时间不明', () => {
    const source = {
      tableName: 'cn_chronicle',
      columns: ['__rowid__', 'key', 'chronicle_text'],
      rows: [{ __rowid__: 1, key: 'CN0001', chronicle_text: '第一段纪要' }],
      def: null
    }
    const entries = composeTableEntries(source, null, CN_ENTRY_UID_BASE, true, '2024-03-15T10:30', 'token1')
    const content = JSON.parse(entries[0]!.content) as Record<string, unknown>
    expect(content.relative_time).toBeUndefined()
  })
})

describe('composeTableEntries uid 分配', () => {
  it('跨表连续递增不重复，displayIndex=uid', () => {
    const sourceA = {
      tableName: 'a',
      columns: ['name'],
      rows: [{ name: 'x' }, { name: 'y' }],
      def: { name: 'a', exportConfig: { enabled: true, entryType: 'keyword', keywordMode: 'custom', keywordColumn: 'name' } } as unknown as TableDef
    }
    const sourceB = {
      tableName: 'b',
      columns: ['name'],
      rows: [{ name: 'z' }],
      def: { name: 'b', exportConfig: { enabled: true, entryType: 'constant' } } as unknown as TableDef
    }
    const a = composeTableEntries(sourceA, [['x'], ['y']], CN_ENTRY_UID_BASE, false)
    const b = composeTableEntries(sourceB, null, CN_ENTRY_UID_BASE + a.length, false)
    const uids = [...a, ...b].map((e) => e.uid)
    expect(new Set(uids).size).toBe(uids.length)
    expect(b[0]!.uid).toBe(CN_ENTRY_UID_BASE + 2)
    expect(b[0]!.displayIndex).toBe(b[0]!.uid)
  })
})

describe('computeRowKeysList custom', () => {
  it('中文逗号/英文逗号拆分，空值行给空数组', async () => {
    const { session } = makeSession()
    const keys = await computeRowKeysList(
      session as never,
      't1',
      { name: 't1', exportConfig: { enabled: true, entryType: 'keyword', keywordMode: 'custom', keywordColumn: 'name' } } as unknown as TableDef,
      ['__rowid__', 'name'],
      [{ __rowid__: 1, name: '甲,乙' }, { __rowid__: 2, name: '丙，丁' }, { __rowid__: 3, name: '' }]
    )
    expect(keys).toEqual([['甲', '乙'], ['丙', '丁'], []])
  })

  it('无 keywordColumn 时全部为空', async () => {
    const { session } = makeSession()
    const keys = await computeRowKeysList(
      session as never,
      't1',
      { name: 't1', exportConfig: { enabled: true, entryType: 'keyword', keywordMode: 'custom', keywordColumn: '' } } as unknown as TableDef,
      ['a'],
      [{ a: 'x' }]
    )
    expect(keys).toEqual([[]])
  })
})

describe('computeRowKeysList ai_prompt', () => {
  it('缓存缺失时调一次 generateKeywordsForRows 并写缓存', async () => {
    const { session, messages } = makeSession()
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const keys = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, rows)
    expect(session.generateKeywordsForRows).toHaveBeenCalledWith('t1', undefined)
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
    expect(keys).toEqual([['甲key'], ['乙key']])
    expect(messages[0]!.extra![keywordsFieldName('t1')]).toBeTruthy()
  })

  it('缓存有效全行匹配时不调 AI', async () => {
    const { session, messages } = makeSession()
    const rows = [{ __rowid__: 1, name: '甲', desc: 'd1' }]
    messages[0]!.extra = {
      [keywordsFieldName('t1')]: JSON.stringify({
        v: 1,
        tf: computeTableFingerprint(T1_DEF, T1_COLUMNS),
        rows: { 1: { k: ['甲key'], f: 'x', id: '甲' } }
      })
    }
    const keys = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, rows)
    expect(session.generateKeywordsForRows).not.toHaveBeenCalled()
    expect(keys).toEqual([['甲key']])
  })

  it('AI 抛错时回退旧缓存匹配行，不 throw', async () => {
    const { session, messages } = makeSession({
      generateKeywordsForRows: vi.fn(async () => {
        throw new Error('boom')
      })
    })
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    messages[0]!.extra = {
      [keywordsFieldName('t1')]: JSON.stringify({
        v: 1,
        tf: computeTableFingerprint(T1_DEF, T1_COLUMNS),
        rows: { 1: { k: ['甲key'], f: 'x', id: '甲' } }
      })
    }
    await expect(computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, rows)).resolves.toEqual([['甲key'], []])
  })

  it('AI 返回全空时返回 null（调用方降级常量）', async () => {
    const { session } = makeSession({
      generateKeywordsForRows: vi.fn(async () => [[], []])
    })
    const rows = [
      { __rowid__: 1, name: '甲', desc: 'd1' },
      { __rowid__: 2, name: '乙', desc: 'd2' }
    ]
    const keys = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, rows)
    expect(keys).toBeNull()
  })
})

describe('computeRuntimeFingerprint', () => {
  it('同数据指纹相同，行变化指纹变化', () => {
    const { session } = makeSession()
    const fp1 = computeRuntimeFingerprint(session as never)
    const fp2 = computeRuntimeFingerprint(session as never)
    expect(fp1).toBe(fp2)
    session.getTableRowsWithRowid.mockReturnValue([
      {
        columns: ['__rowid__', 'name', 'desc'],
        rows: [{ __rowid__: 1, name: '甲改', desc: 'd1' }]
      }
    ])
    const fp3 = computeRuntimeFingerprint(session as never)
    expect(fp3).not.toBe(fp1)
  })

  it('exportConfig.enabled=false 的表不计入指纹（禁用后指纹变化触发重合成清条目）', () => {
    const { session } = makeSession()
    const fp1 = computeRuntimeFingerprint(session as never)
    session.getTableDef.mockReturnValue({
      name: 't1',
      exportConfig: { enabled: false, entryType: 'keyword', keywordMode: 'custom', keywordColumn: 'name' }
    })
    session.getTableRowsWithRowid.mockReturnValue([
      {
        columns: ['__rowid__', 'name'],
        rows: [{ __rowid__: 1, name: '大改', desc: 'x' }]
      }
    ])
    const fp2 = computeRuntimeFingerprint(session as never)
    expect(fp2).not.toBe(fp1)
  })
})

describe('controller build 指纹缓存', () => {
  it('同数据两次 build 返回同一数组引用，改行后重新合成', async () => {
    const { session } = makeSession()
    const controller = createRuntimeWorldbookController()
    const a = await controller.build(session as never)
    const b = await controller.build(session as never)
    expect(b).toBe(a)
    expect(controller.getEntries()).toBe(a)
    expect(a).toHaveLength(2)
    session.getTableRowsWithRowid.mockReturnValue([
      {
        columns: ['__rowid__', 'name', 'desc'],
        rows: [{ __rowid__: 1, name: '甲', desc: 'd1' }]
      }
    ])
    const c = await controller.build(session as never)
    expect(c).not.toBe(a)
    expect(c).toHaveLength(1)
    expect(c[0]!.uid).toBe(CN_ENTRY_UID_BASE)
  })

  it('空表 build 返回空数组且缓存为空', async () => {
    const { session } = makeSession({
      getTableRowsWithRowid: vi.fn(() => [{ columns: ['a'], rows: [] }])
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(0)
    expect(controller.getEntries()).toHaveLength(0)
  })

  it('keyword ai_prompt 全空时降级整表常量条目', async () => {
    const { session } = makeSession({
      getTableDef: vi.fn(() => T1_DEF),
      generateKeywordsForRows: vi.fn(async () => [[], []])
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.constant).toBe(true)
    expect(entries[0]!.key).toEqual(['t1'])
  })

  it('AI 抛错且无缓存时降级整表常量条目（build 不 reject）', async () => {
    const { session } = makeSession({
      getTableDef: vi.fn(() => T1_DEF),
      generateKeywordsForRows: vi.fn(async () => {
        throw new Error('boom')
      })
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.constant).toBe(true)
  })

  it('chronicle 表条目参与合成（uid 从基准开始，order 从 99987 起）', async () => {
    const { session } = makeSession({
      listTables: vi.fn(() => ['cn_chronicle']),
      getTableRowsWithRowid: vi.fn(() => [
        {
          columns: ['__rowid__', 'key', 'chronicle_text', 'important_word'],
          rows: [{ __rowid__: 1, key: 'CN0001', chronicle_text: '纪要', important_word: '词' }]
        }
      ]),
      getTableDef: vi.fn(() => null)
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['CN0001'])
    expect(entries[0]!.order).toBe(99987)
    expect(entries[0]!.uid).toBe(CN_ENTRY_UID_BASE)
  })
})

describe('computeRowKeysList ai_prompt 关键词生成（H6 修复）', () => {
  const ROWS_ONE = [{ __rowid__: 1, name: '甲', desc: 'd1' }]

  it('signal 透传给 generateKeywordsForRows', async () => {
    const ctrl = new AbortController()
    const { session } = makeSession({
      getTableDef: () => T1_DEF,
      getTableRowsWithRowid: () => [{ columns: T1_COLUMNS, rows: ROWS_ONE }],
    })
    const gen = session.generateKeywordsForRows as ReturnType<typeof vi.fn>
    const result = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, ROWS_ONE, ctrl.signal)
    expect(result).toEqual([['甲key'], ['乙key']])
    expect(gen).toHaveBeenCalledWith('t1', ctrl.signal)
  })

  it('聊天切换（token 变更）后生成结果不写入缓存', async () => {
    let tokenCalls = 0
    const { session } = makeSession({
      getChatToken: () => (tokenCalls++ === 0 ? 'token1' : 'token2'),
      getTableDef: () => T1_DEF,
      getTableRowsWithRowid: () => [{ columns: T1_COLUMNS, rows: ROWS_ONE }],
    })
    const result = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, ROWS_ONE)
    expect(result).toEqual([['甲key'], ['乙key']])
    expect(session.chat.readMessageExtra(0, keywordsFieldName('t1'))).toBeUndefined()
  })

  it('token 未变时生成结果写入缓存', async () => {
    const { session } = makeSession({
      getTableDef: () => T1_DEF,
      getTableRowsWithRowid: () => [{ columns: T1_COLUMNS, rows: ROWS_ONE }],
    })
    const result = await computeRowKeysList(session as never, 't1', T1_DEF, T1_COLUMNS, ROWS_ONE)
    expect(result).toEqual([['甲key'], ['乙key']])
    expect(session.chat.readMessageExtra(0, keywordsFieldName('t1'))).toBeTruthy()
  })
})

describe('doBuild 关闭召回时不建纪要投影（M5 修复）', () => {
  it('recallEnabled=false 时 build 不含 cn_chronicle 条目', async () => {
    const { session } = makeSession({
      listTables: vi.fn(() => ['cn_chronicle']),
      getTableRowsWithRowid: vi.fn(() => [
        {
          columns: ['__rowid__', 'key', 'chronicle_text', 'important_word'],
          rows: [{ __rowid__: 1, key: 'CN0001', chronicle_text: '纪要', important_word: '词' }]
        }
      ]),
      getTableDef: vi.fn(() => null),
      getConfig: () => ({ recallEnabled: false }),
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(0)
  })

  it('recallEnabled=true 时纪要投影正常生成', async () => {
    const { session } = makeSession({
      listTables: vi.fn(() => ['cn_chronicle']),
      getTableRowsWithRowid: vi.fn(() => [
        {
          columns: ['__rowid__', 'key', 'chronicle_text', 'important_word'],
          rows: [{ __rowid__: 1, key: 'CN0001', chronicle_text: '纪要', important_word: '词' }]
        }
      ]),
      getTableDef: vi.fn(() => null),
      getConfig: () => ({ recallEnabled: true }),
    })
    const controller = createRuntimeWorldbookController()
    const entries = await controller.build(session as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['CN0001'])
  })
})
