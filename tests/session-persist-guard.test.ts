import { describe, expect, it, vi } from 'vitest'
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
  const persistManual = vi.fn()
  const appendManualSqlLog = vi.fn()
  loose.syncBridge = {
    getRepo: () => ({ removeAllFrames }),
    writeCheckpoint,
    countSnapshots: () => 1,
    persistManual,
    appendManualSqlLog,
  }
  ;(session as unknown as { bindCoreEvents: () => void }).bindCoreEvents()
  return { session, eventSource, chat, removeAllFrames, writeCheckpoint, persistManual, appendManualSqlLog, loose }
}

describe('R2 空库拒写守卫（有帧但加载失败时拒绝覆盖）', () => {
  it('dbLoadOk=false 且有帧 → saveToChat 拒绝写入', () => {
    const { session, loose, persistManual } = setupSession()
    loose.dbLoadOk = false
    session.saveToChat(1)
    expect(persistManual).not.toHaveBeenCalled()
  })

  it('dbLoadOk=false 且无帧（countSnapshots=0）→ 允许（首次初始化）', () => {
    const { session, loose, persistManual } = setupSession()
    loose.dbLoadOk = false
    ;(loose.syncBridge as { countSnapshots: () => number }).countSnapshots = () => 0
    session.saveToChat(1)
    expect(persistManual).toHaveBeenCalled()
  })

  it('dbLoadOk=true → 正常写入且携带 interval=checkpointInterval（手动编辑周期化）', () => {
    const { session, loose, persistManual } = setupSession()
    loose.dbLoadOk = true
    session.saveToChat(1)
    expect(persistManual).toHaveBeenCalledWith(1, expect.objectContaining({ interval: 20 }))
  })

  it('dbLoadOk=false 且有帧 → updateCell（appendManualLog）拒绝写入', () => {
    const { session, loose, appendManualSqlLog } = setupSession()
    loose.dbLoadOk = false
    loose.core = { run: vi.fn() }
    session.updateCell('t', 1, 'c', 'v')
    expect(appendManualSqlLog).not.toHaveBeenCalled()
  })

  it('dbLoadOk=false 且有帧 → persistAfterFill 拒绝写入', () => {
    const { session, loose, persistManual } = setupSession()
    loose.dbLoadOk = false
    session.persistAfterFill(1, [])
    expect(persistManual).not.toHaveBeenCalled()
  })
})

describe('R3 删除消息（payload=删除后 chat.length，删除=连续尾部删除）', () => {
  it('删除后帧链为空（latest-only）且库完好 → 锚定 checkpoint 于 newLength-1 保数据', () => {
    const { eventSource, writeCheckpoint, loose } = setupSession()
    loose.dbLoadOk = true
    ;(loose.syncBridge as { countSnapshots: () => number }).countSnapshots = () => 0
    eventSource.emit(EVENT_MESSAGE_DELETED, 2)
    expect(writeCheckpoint).toHaveBeenCalledWith(1, 'migration', undefined)
  })

  it('删除后仍有帧（every-message 帧链自然回退）→ 不锚定，保持逐楼粒度', () => {
    const { eventSource, writeCheckpoint, loose } = setupSession()
    loose.dbLoadOk = true
    eventSource.emit(EVENT_MESSAGE_DELETED, 2)
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })

  it('payload 非数字 → 用 chat.length 兜底，帧链空时同样锚定', () => {
    const { eventSource, writeCheckpoint, loose, chat } = setupSession()
    loose.dbLoadOk = true
    ;(loose.syncBridge as { countSnapshots: () => number }).countSnapshots = () => 0
    expect(chat).toHaveLength(3)
    eventSource.emit(EVENT_MESSAGE_DELETED)
    expect(writeCheckpoint).toHaveBeenCalledWith(2, 'migration', undefined)
  })

  it('chat 清空（newLength=0）→ removeAllFrames 且不写 checkpoint', () => {
    const { eventSource, writeCheckpoint, removeAllFrames, loose } = setupSession()
    loose.dbLoadOk = true
    eventSource.emit(EVENT_MESSAGE_DELETED, 0)
    expect(removeAllFrames).toHaveBeenCalled()
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })

  it('库加载失败（dbLoadOk=false）→ 不锚定（空库不得固化）', () => {
    const { eventSource, writeCheckpoint, loose } = setupSession()
    loose.dbLoadOk = false
    ;(loose.syncBridge as { countSnapshots: () => number }).countSnapshots = () => 0
    eventSource.emit(EVENT_MESSAGE_DELETED, 2)
    expect(writeCheckpoint).not.toHaveBeenCalled()
  })
})
