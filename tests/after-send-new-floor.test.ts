import { describe, expect, it, vi, beforeEach } from 'vitest'
import { onMessageSentForFill, resetFillScheduler } from '../src/core/table/fill-orchestrator'
import SqliteCore from '../src/db/sqlite/core'
import SqliteSyncBridge from '../src/db/sqlite/sync-bridge'
import { createPersistContext, persistFill } from '../src/db/sqlite/frame-persist'
import type { ChatGateway } from '../src/db/gateways'
import type { CranialNerveSession } from '../src/core/session'
import { resolveFloorSeq, formatChronicleKey } from '../src/core/table/chronicle-keymap'

interface FakeMessage {
  is_user: boolean
  is_system: boolean
  mes: string
  extra: Record<string, unknown>
}

function makePreset(maxTokens = 400) {
  return { id: 'p1', name: 'p', baseURL: 'http://x', apiKey: 'k', model: 'm', maxTokens, temperature: 0, topP: 1, frequencyPenalty: 0, presencePenalty: 0, seed: null, stream: false, responseFormat: 'none' as const, customIncludeBody: '', customExcludeBody: '', customIncludeHeaders: '' }
}

function makeRunSession(
  core: SqliteCore,
  chat: FakeMessage[],
  editorRun: (ctx: { segments: { content: string }[] }) => Promise<unknown>,
  opts: { presetMaxTokens?: number; chronicleToo?: boolean } = {}
): { session: CranialNerveSession, meta: Record<string, unknown> } {
  const meta: Record<string, unknown> = {}
  const gateway = {
    getChat: () => chat,
    readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
    writeMessageExtra: (id: number, key: string, value: unknown) => {
      const m = chat[id]; if (!m) return; if (!m.extra) m.extra = {}; m.extra[key] = value
    },
    saveChat: async () => {},
    readChatMetadata: (key: string) => meta[key],
    writeChatMetadata: (key: string, value: unknown) => { meta[key] = value },
  } as unknown as ChatGateway
  const syncBridge = new SqliteSyncBridge(core, gateway)
  const trigger = 'after-send' as const
  const session = {
    core,
    getConfig: () => ({
      aiPresets: [], activeAiPresetId: '', vector: { embeddingEndpoint: '', embeddingApiKey: '', embeddingModel: '', embeddingBatchSize: 50, rerankEndpoint: '', rerankApiKey: '', rerankModel: '' },
      vectorEnabled: false, snapshotStrategy: 'every-message',
      prompt: { tableEdit: { presets: [], activeId: '', defaultId: '' }, chronicleGen: { presets: [], activeId: '', defaultId: '' }, chronicleRecall: { presets: [], activeId: '', defaultId: '' } },
      tableFill: { autoFillTrigger: trigger, regenerateFill: true, contextDepth: 3, updateFrequency: 1, batchSize: 1, skipFloors: 0, maxRetries: 1, manualUpdateContextDepth: null, manualUpdateBatchSize: null, manualSelectedTables: [], manualIncludeChronicle: false },
      chronicleFill: { autoFillTrigger: opts.chronicleToo ? trigger : 'off', regenerateFill: true, contextDepth: 3, updateFrequency: 1, batchSize: 1, skipFloors: 0, maxRetries: 1, chronicleSendLatestRows: 10, manualUpdateContextDepth: null, manualUpdateBatchSize: null },
      maxRecallItems: 25, recallEnabled: true, recallRecentFixedInjectCount: 5, recallMinScore: 0.45, tableFillPresetId: 'p1', chronicleGenPresetId: 'p1',
      recallPresetId: '', recallContextDepth: 5, retainFloors: 100, checkpointInterval: 20,
      pending: { aiCallTimeoutMs: 60000, aiTimeoutRetries: 1, listModelsTimeoutMs: 10000, writeQueueDrainTimeoutMs: 8000, summarizeOnManualAbort: false, minSummaryLength: 0 },
      tableTemplate: { presets: [], activeId: '', defaultId: '' },
      chronicleTableDef: { name: 'cn_chronicle', displayName: '纪要表', columns: [{ name: 'key', displayName: '编码', type: 'TEXT' }] },
    }),
    getAiPresetForScene: () => makePreset(opts.presetMaxTokens),
    getTemplate: () => ({ tables: [{ name: 't', displayName: 't', columns: [{ name: 'c', displayName: 'c', type: 'TEXT' }], enabled: true }] }),
    chat: { getChat: () => chat, readChatMetadata: (key: string) => meta[key], writeChatMetadata: (key: string, value: unknown) => { meta[key] = value } },
    getActiveSegments: () => [{ id: 's1', name: '正文', role: 'user' as const, content: '正文: {{conversation}}' }],
    worldbook: { getCurrentCharLorebookName: () => null, loadLorebook: async () => ({ entries: {} }) },
    getTableEditor: () => ({ run: editorRun }),
    getSyncBridgeRepo: () => syncBridge.getRepo(),
    applySnapshot: () => {},
    getProgressNotifier: () => undefined,
    getTaskAbortSignal: () => undefined,
    getWriteQueue: () => ({ enqueue: (fn: () => Promise<unknown>) => fn() }),
    getCurrentTemplateId: () => null,
    cleanupOldSnapshots: () => {},
    persistAfterFill: (messageId: number, ops: import('../src/shared/types/storage-frame').MutationOperation[]) => {
      const ctx = createPersistContext(syncBridge.getRepo(), core)
      persistFill(ctx, messageId, ops, { strategy: 'every-message', retainFloors: 100 })
    },
    ensureBoundTemplate: () => {},
    finishFillBucket: () => {},
    getChatToken: () => 'test',
  } as unknown as CranialNerveSession
  return { session, meta }
}

function makeCapturingRun() {
  const captured: string[] = []
  const run = vi.fn(async (ctx: { segments: { content: string }[] }) => {
    captured.push(ctx.segments.map((s) => s.content).join('\n'))
    return { ok: true, attempts: 1, sqls: ['INSERT INTO t (c) VALUES (\'x\')'] }
  })
  return { captured, run }
}

describe('after-send 填表范围包含刚发楼层（楼层时序探究）', () => {
  beforeEach(() => {
    resetFillScheduler()
  })

  it('填表输入截止到刚发楼层：conversation 含新楼层内容与上下文', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const { captured, run } = makeCapturingRun()
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(captured[0]).toContain('new floor content')
    expect(captured[0]).toContain('a1')
    core.dispose()
  })

  it('防御：chat 末尾已有空 AI 占位楼层时切片边界不变（conversation 以刚发楼层结尾）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
      { is_user: false, is_system: false, mes: '', extra: {} },
    ]
    const { captured, run } = makeCapturingRun()
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    expect(captured[0]).toMatch(/User: new floor content$/)
    core.dispose()
  })

  it('空 AI 楼层位于上一轮时 lastAiId 找到它（现状行为，conversation 中为无害空行）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: '', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const { captured, run } = makeCapturingRun()
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(captured[0]).toContain('new floor content')
    core.dispose()
  })

  it('conversationText 剥离刚发楼层的 keys 行、内容完整', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'CN0001 CN0002\n原话内容', extra: {} },
    ]
    const { captured, run } = makeCapturingRun()
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    expect(captured[0]).toContain('原话内容')
    expect(captured[0]).not.toContain('CN0001')
    core.dispose()
  })

  it('填表期间 AI 楼层 push（chat 引用不变）不误中止', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const run = vi.fn(async () => {
      chat.push({ is_user: false, is_system: false, mes: 'ai reply arriving during fill', extra: {} })
      return { ok: true, attempts: 1, sqls: ['INSERT INTO t (c) VALUES (\'x\')'] }
    })
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    core.dispose()
  })
})

describe('分桶：最后一个 bucket 含末尾 user 楼层', () => {
  beforeEach(() => {
    resetFillScheduler()
  })

  it('batchSize=1 多 AI 楼层时，最后一桶 conversation 含刚发楼层', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'u2', extra: {} },
      { is_user: false, is_system: false, mes: 'a3', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const { captured, run } = makeCapturingRun()
    const { session } = makeRunSession(core, chat, run)
    const result = await onMessageSentForFill(session, 4)
    expect(result.ok).toBe(true)
    expect(run).toHaveBeenCalledTimes(2)
    expect(captured[0]).toContain('a1')
    expect(captured[0]).not.toContain('new floor content')
    expect(captured[1]).toContain('new floor content')
    expect(captured[1]).toContain('a3')
    core.dispose()
  })
})

describe('帧锚定：末批帧锚 userMsgId', () => {
  beforeEach(() => {
    resetFillScheduler()
  })

  it('填表后刚发 user 楼层有帧、上一轮 AI 楼层无帧（尾删 user 楼层帧随消息删除）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const { session } = makeRunSession(core, chat, vi.fn(async () => ({
      ok: true,
      attempts: 1,
      sqls: ['INSERT INTO t (c) VALUES (\'x\')'],
    })))
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    const repo = session.getSyncBridgeRepo()!
    expect(repo.loadFrame(2)).not.toBeNull()
    expect(repo.loadFrame(1)).toBeNull()
    core.dispose()
  })
})

describe('keymap：extractSeqFromFrame 向后扫 user 楼层帧', () => {
  beforeEach(() => {
    resetFillScheduler()
  })

  it('末批 seq 在 user 楼层帧时，keymap 丢失后 resolveFloorSeq(lastAiId) 复用同 seq 不新分配', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const chat: FakeMessage[] = [
      { is_user: true, is_system: false, mes: 'u0', extra: {} },
      { is_user: false, is_system: false, mes: 'a1', extra: {} },
      { is_user: true, is_system: false, mes: 'new floor content', extra: {} },
    ]
    const { session } = makeRunSession(core, chat, vi.fn(async () => ({
      ok: true,
      attempts: 1,
      sqls: [`INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('${formatChronicleKey(7)}', '纪要内容')`],
    })), { chronicleToo: true })
    const result = await onMessageSentForFill(session, 2)
    expect(result.ok).toBe(true)
    session.chat.writeChatMetadata('CN_CHRONICLE_KEYMAP', undefined)
    const seq = resolveFloorSeq(session, 1)
    expect(seq).toBe(7)
    core.dispose()
  })
})
