import { describe, expect, it, vi, afterEach } from 'vitest'
import { CranialNerveSession } from '../src/core/session'
import { EVENT_MESSAGE_DELETED } from '../src/shared/constants/events'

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

function setupSession() {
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
        chatId: 'chat1',
        powerUserSettings: {},
      }),
    },
  }
  const session = new CranialNerveSession()
  const loose = session as unknown as Record<string, unknown>
  loose.reloadForChatChange = vi.fn().mockResolvedValue(undefined)
  const chat = [
    { is_user: true, mes: 'u0', extra: {} },
    { is_user: false, mes: 'a1', extra: {} },
    { is_user: false, mes: 'a2', extra: {} },
  ]
  loose.chat = {
    getChat: () => chat,
  }
  const removeAllFrames = vi.fn()
  const writeCheckpoint = vi.fn()
  loose.syncBridge = {
    getRepo: () => ({ removeAllFrames }),
    writeCheckpoint,
    countSnapshots: () => 0,
  }
  loose.dbLoadOk = true
  loose.currentTemplateId = null
  ;(session as unknown as { bindCoreEvents: () => void }).bindCoreEvents()
  return { session, eventSource, removeAllFrames, writeCheckpoint, chat }
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
})

describe('删楼回退（message_deleted）', () => {
  it('删到 0 楼时清空全部帧且不写 checkpoint', () => {
    const { eventSource, removeAllFrames, writeCheckpoint } = setupSession()
    eventSource.emit(EVENT_MESSAGE_DELETED, 0)
    expect(removeAllFrames).toHaveBeenCalled()
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })

  it('删到只剩开场白（1 楼）且聊天无帧时不写 migration checkpoint（修复：数据随删楼回退）', () => {
    const { eventSource, removeAllFrames, writeCheckpoint } = setupSession()
    eventSource.emit(EVENT_MESSAGE_DELETED, 1)
    expect(removeAllFrames).not.toHaveBeenCalled()
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })

  it('删楼后正常触发重建', () => {
    const { session, eventSource, removeAllFrames } = setupSession()
    eventSource.emit(EVENT_MESSAGE_DELETED, 1)
    expect(session.reloadForChatChange).toHaveBeenCalled()
    expect(removeAllFrames).not.toHaveBeenCalled()
  })

  it('有帧的聊天删楼同样不写 checkpoint（只回退重放）', () => {
    const { eventSource, writeCheckpoint } = setupSession()
    eventSource.emit(EVENT_MESSAGE_DELETED, 2)
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })
})
