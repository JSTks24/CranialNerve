import { describe, expect, it, vi } from 'vitest'
import { CranialNerveSession } from '../src/core/session'
import { EVENT_CHAT_RENAMED } from '../src/shared/constants/events'

function makeEventSource() {
  const lastHandlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const onHandlers = new Map<string, ((...args: unknown[]) => unknown)[]>()
  return {
    makeLast(event: string, handler: (...args: unknown[]) => unknown) {
      const arr = lastHandlers.get(event) ?? []
      arr.push(handler)
      lastHandlers.set(event, arr)
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const arr = onHandlers.get(event) ?? []
      arr.push(handler)
      onHandlers.set(event, arr)
    },
    off() {},
    emit(event: string, ...args: unknown[]) {
      onHandlers.get(event)?.forEach((h) => h(...args))
      lastHandlers.get(event)?.forEach((h) => h(...args))
    },
  }
}

interface HostStub {
  worldbook: {
    listWorldbookNames: ReturnType<typeof vi.fn>
    loadLorebook: ReturnType<typeof vi.fn>
    deleteWorldbook: ReturnType<typeof vi.fn>
  }
  vectorIndexStore: { migrate: ReturnType<typeof vi.fn> }
}

function setupSession(): { session: CranialNerveSession; eventSource: ReturnType<typeof makeEventSource>; stub: HostStub } {
  const eventSource = makeEventSource()
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: {
      getContext: () => ({
        chat: [],
        eventSource,
        eventTypes: {},
        extensionSettings: { cranialnerve: {} },
        characters: {},
        characterId: 0,
        chatId: 'old_chat',
        powerUserSettings: {},
      }),
    },
  }
  const session = new CranialNerveSession()
  const loose = session as unknown as Record<string, unknown>
  loose.reloadForChatChange = vi.fn().mockResolvedValue(undefined)
  const stub: HostStub = {
    worldbook: {
      listWorldbookNames: vi.fn(() => ['CN_Data_old_chat']),
      loadLorebook: vi.fn(async () => ({ entries: {} })),
      deleteWorldbook: vi.fn(async () => {}),
    },
    vectorIndexStore: { migrate: vi.fn(async () => {}) },
  }
  loose.worldbook = stub.worldbook
  loose.vectorIndexStore = stub.vectorIndexStore
  ;(session as unknown as { bindCoreEvents: () => void }).bindCoreEvents()
  return { session, eventSource, stub }
}

describe('EVENT_CHAT_RENAMED（单书时代）', () => {
  it('payload 带 .jsonl 后缀时按去后缀 token 迁移向量索引', async () => {
    const { eventSource, stub } = setupSession()
    eventSource.emit(EVENT_CHAT_RENAMED, {
      oldFileName: 'old_chat.jsonl',
      newFileName: 'new_chat.jsonl',
    })
    await vi.waitFor(() => {
      expect(stub.vectorIndexStore.migrate).toHaveBeenCalledWith('old_chat', 'new_chat')
    })
  })

  it('payload 无后缀时兼容（原样透传）', async () => {
    const { eventSource, stub } = setupSession()
    eventSource.emit(EVENT_CHAT_RENAMED, {
      oldFileName: 'old_chat',
      newFileName: 'new_chat',
    })
    await vi.waitFor(() => {
      expect(stub.vectorIndexStore.migrate).toHaveBeenCalledWith('old_chat', 'new_chat')
    })
  })

  it('重命名不再迁移/删除世界书（运行时注入无书）', async () => {
    const { eventSource, stub } = setupSession()
    eventSource.emit(EVENT_CHAT_RENAMED, {
      oldFileName: 'old_chat.jsonl',
      newFileName: 'new_chat.jsonl',
    })
    await vi.waitFor(() => {
      expect(stub.vectorIndexStore.migrate).toHaveBeenCalled()
    })
    expect(stub.worldbook.deleteWorldbook).not.toHaveBeenCalled()
  })
})
