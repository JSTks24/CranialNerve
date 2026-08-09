import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { CranialNerveSession } from '../src/core/session'
import type { AutoFillTrigger } from '../src/shared/types/config'
import {
  EVENT_GENERATION_AFTER_COMMANDS,
  EVENT_GENERATION_ENDED,
  EVENT_GENERATION_STARTED,
  EVENT_GENERATION_STOPPED,
} from '../src/shared/constants/events'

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

interface SetupOpts {
  chat: unknown[]
  eventSource: ReturnType<typeof makeEventSource>
  frequency: number
  trigger?: AutoFillTrigger
  regenerateFill?: boolean
}

function setupHost(opts: SetupOpts) {
  const ctx = {
    chat: opts.chat,
    eventSource: opts.eventSource,
    eventTypes: {},
    extensionSettings: {
      cranialnerve: {
        tableFill: {
          autoFillTrigger: opts.trigger ?? 'after-ai',
          regenerateFill: opts.regenerateFill ?? true,
          contextDepth: 3,
          updateFrequency: opts.frequency,
          batchSize: 3,
          skipFloors: 0,
          maxRetries: 3,
        },
        chronicleFill: {
          autoFillTrigger: 'off',
          regenerateFill: false,
        },
        pending: {
          aiCallTimeoutMs: 60000,
          aiTimeoutRetries: 1,
          listModelsTimeoutMs: 10000,
          writeQueueDrainTimeoutMs: 8000,
          summarizeOnManualAbort: false,
          minSummaryLength: 0,
        },
      },
    },
    characters: {},
    characterId: 0,
    chatId: 'test_chat',
    powerUserSettings: {},
  }
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: { getContext: () => ctx },
  }
}

interface SessionStub {
  syncBridge: unknown
  reloadForChatChange: () => Promise<void>
  getAiPresetForScene: () => null
  bindCoreEvents: () => void
  regenerateFillPending: boolean
  realGenerationPending: boolean
}

function stubSession(session: CranialNerveSession, removeFrame: ReturnType<typeof vi.fn>, removeFramesFrom: ReturnType<typeof vi.fn>) {
  const stub = session as unknown as SessionStub
  stub.syncBridge = { getRepo: () => ({ removeFrame, removeFramesFrom }) }
  stub.reloadForChatChange = vi.fn().mockResolvedValue(undefined)
  stub.getAiPresetForScene = vi.fn(() => null)
  stub.bindCoreEvents()
  return stub
}

describe('regenerate 事件时序（模拟酒馆 Generate）', () => {
  let originalWindow: unknown

  beforeEach(() => {
    originalWindow = (globalThis as unknown as { window?: unknown }).window
  })

  afterEach(() => {
    ;(globalThis as unknown as { window?: unknown }).window = originalWindow
  })

  it('regenerate 后清旧帧 + 强制总结（force 跳过 frequency）', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 2 })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const removeFramesFrom = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, removeFramesFrom)
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    expect(removeFrame).not.toHaveBeenCalled()

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'brand new reply content'

    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await vi.waitFor(() => {
      expect(removeFramesFrom).toHaveBeenCalledWith(1)
    })

    await vi.waitFor(() => {
      expect(getAiPresetForScene).toHaveBeenCalled()
    })
  })

  it('regenerate 中止（STOPPED）不删帧，数据保留', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1 })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, vi.fn())
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    eventSource.emit(EVENT_GENERATION_STOPPED)
    ;(chat[1] as { mes: string }).mes = 'partial content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(removeFrame).not.toHaveBeenCalled()
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('非 regenerate 正常生成 + frequency 未达不总结', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 2 })

    const session = new CranialNerveSession()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, vi.fn(), vi.fn())
    stub.getAiPresetForScene = getAiPresetForScene
    stub.realGenerationPending = true

    eventSource.emit(EVENT_GENERATION_STARTED, 'normal')
    ;(chat[1] as { mes: string }).mes = 'new content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('regenerate 但 trigger=off 仍不总结', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 2, trigger: 'off' })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, vi.fn())
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'brand new reply content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('after-send 模式 regenerate 不总结（等下次 message_sent）', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1, trigger: 'after-send' })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, vi.fn())
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'brand new reply content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('after-ai 但 regenerateFill=false 时 regenerate 不总结', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 2, trigger: 'after-ai', regenerateFill: false })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, vi.fn())
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'brand new reply content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })
})

describe('regenerate/swipe 失败判定', () => {
  let originalWindow: unknown

  beforeEach(() => {
    originalWindow = (globalThis as unknown as { window?: unknown }).window
  })

  afterEach(() => {
    ;(globalThis as unknown as { window?: unknown }).window = originalWindow
  })

  interface HostCtx {
    streamingProcessor?: { isStopped?: boolean; isFinished?: boolean }
  }

  function setStreamingProcessor(sp: { isStopped?: boolean; isFinished?: boolean } | undefined) {
    const host = (globalThis as unknown as { window?: { SillyTavern?: { getContext: () => HostCtx } } }).window
    if (host?.SillyTavern) {
      const base = host.SillyTavern.getContext()
      host.SillyTavern = { getContext: () => ({ ...base, streamingProcessor: sp }) }
    }
  }

  it('regenerate 流式失败：保留该楼数据，跳过重填', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1 })
    setStreamingProcessor({ isStopped: true, isFinished: false })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const removeFramesFrom = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, removeFramesFrom)
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'partial content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(removeFramesFrom).not.toHaveBeenCalled()
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('regenerate 非流式失败（旧消息被删且无新消息）：保留该楼数据，跳过重填', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1 })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const removeFramesFrom = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, removeFramesFrom)
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'regenerate')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    chat.splice(1, 1)
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(removeFramesFrom).not.toHaveBeenCalled()
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('swipe 失败（楼层内容未变）：保留该楼数据，跳过重填', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1 })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const removeFramesFrom = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, removeFramesFrom)
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'swipe')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'swipe', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(removeFramesFrom).not.toHaveBeenCalled()
    expect(getAiPresetForScene).not.toHaveBeenCalled()
  })

  it('swipe 成功（楼层内容更新）：回退旧帧并重填', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    setupHost({ chat, eventSource, frequency: 1 })

    const session = new CranialNerveSession()
    const removeFrame = vi.fn()
    const removeFramesFrom = vi.fn()
    const getAiPresetForScene = vi.fn(() => null)
    const stub = stubSession(session, removeFrame, removeFramesFrom)
    stub.getAiPresetForScene = getAiPresetForScene

    eventSource.emit(EVENT_GENERATION_STARTED, 'swipe')
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'swipe', {}, false)

    await vi.waitFor(() => {
      expect(stub.regenerateFillPending).toBe(true)
    })

    ;(chat[1] as { mes: string }).mes = 'brand new swipe content'
    eventSource.emit(EVENT_GENERATION_ENDED, chat.length)

    await vi.waitFor(() => {
      expect(removeFramesFrom).toHaveBeenCalledWith(1)
    })

    await vi.waitFor(() => {
      expect(getAiPresetForScene).toHaveBeenCalled()
    })
  })
})
