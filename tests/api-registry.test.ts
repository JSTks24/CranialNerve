import { describe, expect, it, vi, beforeEach } from 'vitest'
import { getCNApi } from '../src/core/api/registry'
import NameMapper from '../src/shared/namemapper'
import { isFillInProgress, getFillState } from '../src/core/table/fill-orchestrator'

vi.mock('../src/core/session', () => {
  return {
    getSession: () => mockSession,
  }
})

const mockSession: Record<string, unknown> = {}

beforeEach(() => {
  const mapper = new NameMapper([
    {
      name: 'inventory',
      displayName: '背包物品表',
      columns: [
        { name: 'quantity', displayName: '数量', type: 'TEXT' },
        { name: 'item_name', displayName: '物品名', type: 'TEXT' },
      ],
    },
  ])
  Object.assign(mockSession, {
    initGameSession: vi.fn(),
    initGameSessionFromCard: vi.fn(() => null),
    getCardTemplate: vi.fn(() => null),
    listTables: vi.fn(() => ['inventory']),
    getTableDef: vi.fn(() => null),
    getTableData: vi.fn(() => []),
    getTableRowsWithRowid: vi.fn(() => []),
    updateCell: vi.fn(() => true),
    insertRow: vi.fn(),
    deleteRow: vi.fn(),
    getNameMapper: vi.fn(() => mapper),
    exportSnapshot: vi.fn(() => ({ format: 'cn-table-checkpoint' })),
    importSnapshot: vi.fn(async () => ({ ok: true })),
    listSnapshotIndices: vi.fn(() => [1]),
    getChronicleRecaller: vi.fn(() => null),
    getChronicleEntries: vi.fn(() => []),
    getChatToken: vi.fn(() => 'token1'),
    getWriteQueue: vi.fn(() => ({ enqueue: vi.fn(async (fn: () => unknown) => fn()) })),
    getConfig: vi.fn(() => ({})),
    saveConfig: vi.fn(),
    getActiveAiPreset: vi.fn(() => null),
  })
})

describe('CN_API 分组命名空间兼容（B.1 修复）', () => {
  it('平坦与分组双写法并存且指向同一实现', () => {
    const api = getCNApi() as Record<string, Function>
    const table = api.table as unknown as Record<string, Function>
    expect(api.listTables).toBe(table.listTables)
    expect(table.listTables!()).toEqual(['inventory'])
    expect(api.listTables!()).toEqual(['inventory'])
  })

  it('六个分组命名空间全部挂载', () => {
    const api = getCNApi() as Record<string, unknown>
    for (const group of ['session', 'table', 'fill', 'chronicle', 'time', 'config']) {
      expect(typeof api[group]).toBe('object')
    }
  })
})

describe('CN_API 双参重载（B.2 修复）', () => {
  it('toEnglish/toChinese/isChinese 支持 (table, col) 双参', () => {
    const api = getCNApi() as Record<string, Function>
    expect(api.toEnglish!('背包物品表', '数量')).toBe('quantity')
    expect(api.toChinese!('inventory', 'quantity')).toBe('数量')
    expect(api.isChinese!('背包物品表', '数量')).toBe(true)
    expect(api.isChinese!('inventory', 'quantity')).toBe(false)
  })

  it('单参调用保持原有语义', () => {
    const api = getCNApi() as Record<string, Function>
    expect(api.toEnglish!('背包物品表')).toBe('inventory')
    expect(api.toChinese!('inventory')).toBe('背包物品表')
  })
})

describe('CN_API 扩充能力（B.3/B.4）', () => {
  it('readTemplateFromCard 包装 getCardTemplate', () => {
    const api = getCNApi() as Record<string, Function>
    expect(api.readTemplateFromCard!()).toBeNull()
    expect(mockSession.getCardTemplate).toHaveBeenCalled()
  })

  it('快照导出/导入/列表', async () => {
    const api = getCNApi() as Record<string, Function>
    expect(api.exportSnapshot!()).toEqual({ format: 'cn-table-checkpoint' })
    expect(await api.importSnapshot!({})).toEqual({ ok: true })
    expect(api.listSnapshotIndices!()).toEqual([1])
  })

  it('纪要手动填充与状态订阅', async () => {
    const api = getCNApi() as Record<string, Function>
    expect(typeof api.runManualChronicleFill).toBe('function')
    expect(typeof api.runManualChronicleCatchUp).toBe('function')
    expect(typeof api.subscribeFillState).toBe('function')
    expect(api.getFillState!()).toEqual(getFillState())
    expect(api.isFillInProgress!()).toBe(isFillInProgress())
  })

  it('subscribeFillState 返回取消订阅函数', () => {
    const api = getCNApi() as Record<string, Function>
    const unsub = api.subscribeFillState!(() => {}) as () => void
    expect(typeof unsub).toBe('function')
    unsub()
  })

  it('getChronicleEntries 直通 session', () => {
    const api = getCNApi() as Record<string, Function>
    const chronicle = api.chronicle as unknown as Record<string, Function>
    expect(chronicle.getChronicleEntries!()).toEqual([])
    expect(mockSession.getChronicleEntries).toHaveBeenCalled()
  })
})
