import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  createRuntimeWorldbookController,
  registerRuntimeWorldbookInjection,
  unregisterRuntimeWorldbookInjection,
  getRuntimeWorldbookController,
  refreshRuntimeWorldbook,
  getRuntimeWorldbookEntries,
  CN_RUNTIME_WORLD
} from '../src/core/worldbook/runtime-worldbook'
import { EVENT_WORLDINFO_ENTRIES_LOADED } from '../src/shared/constants/events'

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
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const event = {
    on: vi.fn((ev: string, handler: (...args: unknown[]) => unknown) => {
      const arr = handlers.get(ev) ?? []
      arr.push(handler)
      handlers.set(ev, arr)
    }),
    off: vi.fn((ev: string, handler: (...args: unknown[]) => unknown) => {
      const arr = handlers.get(ev) ?? []
      const idx = arr.indexOf(handler)
      if (idx >= 0) {
        arr.splice(idx, 1)
      }
    }),
    emit: vi.fn(async (ev: string, ...args: unknown[]) => {
      for (const h of handlers.get(ev) ?? []) {
        await h(...args)
      }
    })
  }
  const session = {
    getChatToken: () => 'token1',
    chat,
    event,
    isChatActive: vi.fn(() => true),
    listTables: vi.fn(() => ['t1']),
    getTableRowsWithRowid: vi.fn(() => [
      {
        columns: ['__rowid__', 'name', 'desc'],
        rows: [{ __rowid__: 1, name: '甲', desc: 'd1' }]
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
    generateKeywordsForRows: vi.fn(async () => [['甲key']]),
    getChronicleTableDef: () => ({ name: 'cn_chronicle', columns: [] }),
    getTaskAbortSignal: vi.fn(() => undefined),
    ...overrides
  }
  return { session, handlers }
}

beforeEach(() => {
  const c = getRuntimeWorldbookController()
  c.unregister()
})

describe('register/unregister', () => {
  it('register 幂等：重复注册只注册一个监听并 warn', () => {
    const { session } = makeSession()
    registerRuntimeWorldbookInjection(session as never)
    registerRuntimeWorldbookInjection(session as never)
    const controller = getRuntimeWorldbookController()
    expect(controller.isRegistered()).toBe(true)
    expect(session.event.on).toHaveBeenCalledTimes(1)
    expect(session.event.on).toHaveBeenCalledWith(EVENT_WORLDINFO_ENTRIES_LOADED, expect.any(Function))
  })

  it('unregister 注销监听并清除状态', () => {
    const { session } = makeSession()
    registerRuntimeWorldbookInjection(session as never)
    unregisterRuntimeWorldbookInjection()
    expect(session.event.off).toHaveBeenCalledWith(EVENT_WORLDINFO_ENTRIES_LOADED, expect.any(Function))
    expect(getRuntimeWorldbookController().isRegistered()).toBe(false)
  })
})

describe('emit 注入', () => {
  it('仅 globalLore 被 push，条目带 world=CN_RUNTIME 与 vectorized=false，其余数组原样', async () => {
    const { session, handlers } = makeSession()
    registerRuntimeWorldbookInjection(session as never)
    const globalLore: unknown[] = [{ uid: 1, world: 'user_book' }]
    const characterLore: unknown[] = []
    const chatLore: unknown[] = [{ uid: 2, world: 'chat_book' }]
    const personaLore: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await h({ globalLore, characterLore, chatLore, personaLore })
    }
    expect(globalLore).toHaveLength(2)
    const pushed = globalLore[1] as { world: string; vectorized: boolean; key: string[]; uid: number }
    expect(pushed.world).toBe(CN_RUNTIME_WORLD)
    expect(pushed.vectorized).toBe(false)
    expect(pushed.key).toEqual(['甲'])
    expect(pushed.uid).toBe(1000000)
    expect(characterLore).toHaveLength(0)
    expect(chatLore).toHaveLength(1)
    expect(personaLore).toHaveLength(0)
  })

  it('空表不 push', async () => {
    const { session, handlers } = makeSession({
      getTableRowsWithRowid: vi.fn(() => [{ columns: ['a'], rows: [] }])
    })
    registerRuntimeWorldbookInjection(session as never)
    const globalLore: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await h({ globalLore })
    }
    expect(globalLore).toHaveLength(0)
  })

  it('isChatActive=false 不 push', async () => {
    const { session, handlers } = makeSession({
      isChatActive: vi.fn(() => false)
    })
    registerRuntimeWorldbookInjection(session as never)
    const globalLore: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await h({ globalLore })
    }
    expect(globalLore).toHaveLength(0)
  })

  it('AI 抛错时监听器不 reject，emit 正常返回', async () => {
    const { session, handlers } = makeSession({
      getTableDef: vi.fn(() => ({
        name: 't1',
        exportConfig: {
          enabled: true,
          entryType: 'keyword',
          keywordMode: 'ai_prompt',
          keywordColumn: ''
        }
      })),
      generateKeywordsForRows: vi.fn(async () => {
        throw new Error('boom')
      })
    })
    registerRuntimeWorldbookInjection(session as never)
    const globalLore: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await expect(h({ globalLore })).resolves.toBeUndefined()
    }
    expect(globalLore.length).toBeGreaterThan(0)
  })

  it('unregister 后 emit 不再 push', async () => {
    const { session, handlers } = makeSession()
    registerRuntimeWorldbookInjection(session as never)
    unregisterRuntimeWorldbookInjection()
    const globalLore: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await h({ globalLore })
    }
    expect(globalLore).toHaveLength(0)
  })

  it('连续两次 emit 第二次复用缓存（generateKeywordsForRows 仅一次）', async () => {
    const { session, handlers } = makeSession({
      getTableDef: vi.fn(() => ({
        name: 't1',
        exportConfig: {
          enabled: true,
          entryType: 'keyword',
          keywordMode: 'ai_prompt',
          keywordColumn: ''
        }
      }))
    })
    registerRuntimeWorldbookInjection(session as never)
    const globalLoreA: unknown[] = []
    const globalLoreB: unknown[] = []
    for (const h of handlers.get(EVENT_WORLDINFO_ENTRIES_LOADED) ?? []) {
      await h({ globalLore: globalLoreA })
      await h({ globalLore: globalLoreB })
    }
    expect(session.generateKeywordsForRows).toHaveBeenCalledTimes(1)
    expect(globalLoreA).toHaveLength(1)
    expect(globalLoreB).toHaveLength(1)
  })
})

describe('refreshRuntimeWorldbook / getRuntimeWorldbookEntries', () => {
  it('refresh 返回条目数并刷新缓存', async () => {
    const { session } = makeSession()
    const controller = getRuntimeWorldbookController()
    const count = await refreshRuntimeWorldbook(session as never)
    expect(count).toBe(1)
    expect(controller.getEntries()).toHaveLength(1)
  })

  it('getRuntimeWorldbookEntries 与 controller.build 结果一致', async () => {
    const { session } = makeSession()
    const entries = await getRuntimeWorldbookEntries(session as never)
    expect(entries).toHaveLength(1)
    expect(entries[0]!.key).toEqual(['甲'])
  })
})

describe('createRuntimeWorldbookController 独立实例', () => {
  it('独立实例互不影响（注册状态隔离）', async () => {
    const { session } = makeSession()
    const a = createRuntimeWorldbookController()
    const b = createRuntimeWorldbookController()
    a.register(session as never)
    expect(a.isRegistered()).toBe(true)
    expect(b.isRegistered()).toBe(false)
    expect(session.event.on).toHaveBeenCalledTimes(1)
    a.unregister()
    expect(a.isRegistered()).toBe(false)
  })
})
