import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import { CranialNerveSession } from '../src/core/session'
import {
  EVENT_MESSAGE_SENT,
  EVENT_GENERATE_AFTER_COMBINE_PROMPTS,
  EVENT_GENERATION_AFTER_COMMANDS,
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

function makePreset() {
  return { id: 'p1', name: 'p', baseURL: 'http://x', apiKey: 'k', model: 'm', maxTokens: 400, temperature: 0, topP: 1, frequencyPenalty: 0, presencePenalty: 0, seed: null, stream: false, responseFormat: 'none' as const, customIncludeBody: '', customExcludeBody: '', customIncludeHeaders: '' }
}

interface SetupOpts {
  chat: unknown[]
  eventSource: ReturnType<typeof makeEventSource>
  editorRun?: (ctx: unknown) => Promise<unknown>
  aiPresetForScene?: (scene: string) => ReturnType<typeof makePreset> | null
}

function setupHost(opts: SetupOpts) {
  const stopGeneration = vi.fn()
  const ctx = {
    chat: opts.chat,
    eventSource: opts.eventSource,
    eventTypes: {},
    chatMetadata: {},
    stopGeneration,
    extensionSettings: {
      cranialnerve: {
        tableFill: { autoFillTrigger: 'after-send', regenerateFill: true, contextDepth: 3, updateFrequency: 1, batchSize: 1, skipFloors: 0, maxRetries: 1 },
        chronicleFill: { autoFillTrigger: 'after-send', regenerateFill: true, contextDepth: 3, updateFrequency: 1, batchSize: 1, skipFloors: 0, maxRetries: 1 },
        recallEnabled: true,
        recallPresetId: 'p2',
        tableFillPresetId: 'p1',
        chronicleGenPresetId: 'p1',
        chronicleTableDef: { name: 'cn_chronicle', displayName: '纪要表', columns: [{ name: 'key', displayName: '编码', type: 'TEXT' }, { name: 'chronicle_text', displayName: '纪要正文', type: 'TEXT' }] },
        pending: { aiCallTimeoutMs: 60000, aiTimeoutRetries: 1, listModelsTimeoutMs: 10000, writeQueueDrainTimeoutMs: 8000, summarizeOnManualAbort: false, minSummaryLength: 0 },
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
  return { stopGeneration }
}

interface SessionStub {
  syncBridge: unknown
  reloadForChatChange: () => Promise<void>
  getAiPresetForScene: (scene: string) => ReturnType<typeof makePreset> | null
  bindCoreEvents: () => void
  core: { listTables: () => string[]; exec: (sql: string) => unknown }
  getTableEditor: () => { run: (ctx: unknown) => Promise<unknown> }
  getTemplate: () => { tables: { name: string; displayName: string; columns: { name: string; displayName: string; type: string }[]; enabled: boolean }[] }
  getActiveSegments: () => { id: string; name: string; role: 'user'; content: string }[]
  getWriteQueue: () => { enqueue: (fn: () => Promise<unknown>) => Promise<unknown> }
  getSyncBridgeRepo: () => null
  getProgressNotifier: () => undefined
  getTaskAbortSignal: () => undefined
  getChatToken: () => string
  getCurrentTemplateId: () => null
  ensureBoundTemplate: () => void
  persistAfterFill: () => void
  finishFillBucket: () => void
  cleanupOldSnapshots: () => void
  getChronicleRecaller: () => { recall: () => Promise<unknown[]> }
  worldbook: { getCurrentCharLorebookName: () => null; loadLorebook: () => Promise<{ entries: Record<string, unknown> }> }
  fillFailedBeforeGeneration: boolean
}

function stubSession(session: CranialNerveSession, opts: SetupOpts, core?: import('../src/db/sqlite/core').default): SessionStub {
  const stub = session as unknown as SessionStub
  if (core) (stub as unknown as { core: unknown }).core = core
  stub.syncBridge = null
  stub.reloadForChatChange = vi.fn().mockResolvedValue(undefined)
  stub.getAiPresetForScene = opts.aiPresetForScene ?? vi.fn(() => null)
  stub.getTableEditor = () => ({ run: opts.editorRun ?? vi.fn(async () => ({ ok: true, attempts: 1, sqls: [] })) })
  stub.getTemplate = () => ({ tables: [{ name: 't', displayName: 't', columns: [{ name: 'c', displayName: 'c', type: 'TEXT' }], enabled: true }] })
  stub.getActiveSegments = () => [{ id: 's1', name: '正文', role: 'user', content: '正文: {{conversation}}' }]
  stub.getWriteQueue = () => ({ enqueue: (fn: () => Promise<unknown>) => fn() })
  stub.getSyncBridgeRepo = () => null
  stub.getProgressNotifier = () => undefined
  stub.getTaskAbortSignal = () => undefined
  stub.getChatToken = () => 'test'
  stub.getCurrentTemplateId = () => null
  stub.ensureBoundTemplate = () => {}
  stub.persistAfterFill = () => {}
  stub.finishFillBucket = () => {}
  stub.cleanupOldSnapshots = () => {}
  stub.getChronicleRecaller = () => ({ recall: vi.fn(async () => []) })
  stub.worldbook = { getCurrentCharLorebookName: () => null, loadLorebook: async () => ({ entries: {} }) }
  stub.bindCoreEvents()
  return stub
}

describe('after-send 填表失败中断生成', () => {
  let originalWindow: unknown

  beforeEach(() => {
    originalWindow = (globalThis as unknown as { window?: unknown }).window
  })

  afterEach(() => {
    ;(globalThis as unknown as { window?: unknown }).window = originalWindow
  })

  it('runtime 失败 → 标志置位 → GENERATE_AFTER_COMBINE_PROMPTS 触发 → stopGeneration 被调用且标志清除', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor', extra: {} },
    ]
    const eventSource = makeEventSource()
    const { stopGeneration } = setupHost({ chat, eventSource })

    const session = new CranialNerveSession()
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    core.run('CREATE TABLE cn_chronicle (key TEXT, chronicle_text TEXT)')
    const stub = stubSession(session, { chat, eventSource }, core)
    stub.getAiPresetForScene = () => makePreset()
    ;(stub as unknown as { getTableEditor: () => { run: () => Promise<unknown> } }).getTableEditor = () => ({
      run: async () => ({ ok: false, attempts: 1, error: 'AI 调用失败', errorCategory: 'model' }),
    })

    eventSource.emit(EVENT_MESSAGE_SENT, 2)

    await vi.waitFor(() => {
      expect(stub.fillFailedBeforeGeneration).toBe(true)
    })
    expect((chat[2] as { extra?: Record<string, unknown> }).extra?.['CN_OPENING']).toBeUndefined()

    eventSource.emit(EVENT_GENERATE_AFTER_COMBINE_PROMPTS, { prompt: 'p', dryRun: false })

    await vi.waitFor(() => {
      expect(stopGeneration).toHaveBeenCalled()
    })
    expect(stub.fillFailedBeforeGeneration).toBe(false)
  })

  it('config 失败（无 AI 预设）不中断生成，召回照常执行（表空 → CN_OPENING 写入）', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor', extra: {} },
    ]
    const eventSource = makeEventSource()
    const { stopGeneration } = setupHost({ chat, eventSource })

    const session = new CranialNerveSession()
    const stub = stubSession(session, { chat, eventSource })
    stub.getAiPresetForScene = vi.fn((id: string) => (id === 'p2' ? makePreset() : null))

    eventSource.emit(EVENT_MESSAGE_SENT, 2)

    await vi.waitFor(() => {
      expect((chat[2] as { extra?: Record<string, unknown> }).extra?.['CN_OPENING']).toBe(true)
    })
    expect(stub.fillFailedBeforeGeneration).toBe(false)
    expect(stopGeneration).not.toHaveBeenCalled()
  })

  it('aborted（用户中止填表）不中断生成', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor', extra: {} },
    ]
    const eventSource = makeEventSource()
    const { stopGeneration } = setupHost({ chat, eventSource })

    const session = new CranialNerveSession()
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    core.run('CREATE TABLE cn_chronicle (key TEXT, chronicle_text TEXT)')
    const stub = stubSession(session, { chat, eventSource }, core)
    stub.getAiPresetForScene = () => makePreset()
    ;(stub as unknown as { getTableEditor: () => { run: () => Promise<unknown> } }).getTableEditor = () => ({
      run: async () => ({ ok: false, attempts: 1, error: 'aborted' }),
    })

    const { onMessageSentForFill } = await import('../src/core/table/fill-orchestrator')
    const fillResult = await onMessageSentForFill(session, 2)
    expect(fillResult.error).toBe('aborted')

    eventSource.emit(EVENT_MESSAGE_SENT, 2)

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stub.fillFailedBeforeGeneration).toBe(false)
    expect(stopGeneration).not.toHaveBeenCalled()
  })

  it('dryRun 守卫：dryRun=true 时不调用 stopGeneration（标志已清除）', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor', extra: {} },
    ]
    const eventSource = makeEventSource()
    const { stopGeneration } = setupHost({ chat, eventSource })

    const session = new CranialNerveSession()
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    core.run('CREATE TABLE cn_chronicle (key TEXT, chronicle_text TEXT)')
    const stub = stubSession(session, { chat, eventSource }, core)
    stub.getAiPresetForScene = () => makePreset()
    ;(stub as unknown as { getTableEditor: () => { run: () => Promise<unknown> } }).getTableEditor = () => ({
      run: async () => ({ ok: false, attempts: 1, error: 'AI 调用失败', errorCategory: 'model' }),
    })

    eventSource.emit(EVENT_MESSAGE_SENT, 2)

    await vi.waitFor(() => {
      expect(stub.fillFailedBeforeGeneration).toBe(true)
    })

    eventSource.emit(EVENT_GENERATE_AFTER_COMBINE_PROMPTS, { prompt: 'p', dryRun: true })

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(stub.fillFailedBeforeGeneration).toBe(false)
  })

  it('regenerate 清除遗留失败标志（不误中止 regenerate 生成）', async () => {
    const chat = [
      { is_user: true, is_system: false, mes: 'hi', extra: {} },
      { is_user: false, is_system: false, mes: 'old reply', extra: {} },
    ]
    const eventSource = makeEventSource()
    const { stopGeneration } = setupHost({ chat, eventSource })

    const session = new CranialNerveSession()
    const stub = stubSession(session, { chat, eventSource })

    stub.fillFailedBeforeGeneration = true
    eventSource.emit(EVENT_GENERATION_AFTER_COMMANDS, 'regenerate', {}, false)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stub.fillFailedBeforeGeneration).toBe(false)
    expect(stopGeneration).not.toHaveBeenCalled()
  })
})
