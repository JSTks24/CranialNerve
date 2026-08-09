import { describe, expect, it, vi } from 'vitest'
import { onPromptReady } from '../src/core/chronicle/recall-orchestrator'
import { RECALL_FIELD_PREFIX, OPENING_FIELD_PREFIX } from '../src/shared/constants'
import type { CranialNerveSession } from '../src/core/session'

vi.mock('@db/gateways/host-state', () => ({
  getPersonaDescription: () => '',
  getCharDescription: () => '',
  getUserName: () => 'User',
}))

interface FakeMessage {
  is_user: boolean
  is_system: boolean
  mes: string
  extra: Record<string, unknown>
}

function makePreset() {
  return { id: 'p1', name: 'p', baseURL: 'http://x', apiKey: 'k', model: 'm', maxTokens: 100, temperature: 0, topP: 1, frequencyPenalty: 0, presencePenalty: 0, seed: null, stream: false, responseFormat: 'none' as const, customIncludeBody: '', customExcludeBody: '', customIncludeHeaders: '' }
}

function makeSession(chat: FakeMessage[], recallItems: unknown[], recallEnabled = true, hasChronicle = true) {
  const writeMessageExtra = vi.fn()
  const saveChat = vi.fn(async () => {})
  const renderRecallCard = vi.fn()
  const recaller = vi.fn(async () => recallItems)
  const getProgressNotifier = vi.fn(() => undefined)
  const session = {
    getConfig: () => ({
      recallEnabled,
      recallPresetId: 'p1',
      recallContextDepth: 5,
      maxRecallItems: 25,
      recallRecentFixedInjectCount: 5,
      recallMinScore: 0.45,
      vectorEnabled: false,
      vector: { embeddingEndpoint: '', embeddingApiKey: '', embeddingModel: '', rerankEndpoint: '', rerankApiKey: '', rerankModel: '' },
      pending: { aiCallTimeoutMs: 0, aiTimeoutRetries: 1 },
    }),
    getAiPresetForScene: () => makePreset(),
    getChronicleRecaller: () => ({ recall: recaller }),
    getTableRowsWithRowid: () => (hasChronicle ? [{ rows: [{ key: 'CN0001' }] }] : [{ rows: [] }]),
    getActiveSegments: () => [],
    chat: {
      getChat: () => chat,
      writeMessageExtra,
      saveChat,
    },
    getProgressNotifier,
    getTaskAbortSignal: () => undefined,
    getChatToken: () => 'test',
    getWriteQueue: () => ({ enqueue: (fn: () => Promise<unknown>) => fn() }),
    renderRecallCard,
  } as unknown as CranialNerveSession
  return { session, writeMessageExtra, saveChat, renderRecallCard, recaller, getProgressNotifier }
}

function makeChat(): FakeMessage[] {
  return [
    { is_user: false, is_system: false, mes: 'greeting', extra: {} },
    { is_user: true, is_system: false, mes: 'hi', extra: {} },
  ]
}

function makeItem(key: string) {
  return { key, timeDeltaText: '昨天', entry: { timeStart: '2026-08-01', timeEnd: '2026-08-01', content: { location: '王都', summary: '事件纪要' } } }
}

describe('onPromptReady 开场白标记', () => {
  it('召回结果为空时写 CN_OPENING 标记并保存（证明 CN 参与该聊天）', async () => {
    const chat = makeChat()
    const { session, writeMessageExtra, saveChat } = makeSession(chat, [])
    const ok = await onPromptReady(session, 1)
    expect(ok).toBe(true)
    expect(writeMessageExtra).toHaveBeenCalledWith(1, OPENING_FIELD_PREFIX, true)
    expect(writeMessageExtra).not.toHaveBeenCalledWith(expect.anything(), RECALL_FIELD_PREFIX, expect.anything())
    expect(saveChat).toHaveBeenCalled()
  })

  it('召回有条目时走正常召回路径，不写 CN_OPENING', async () => {
    const chat = makeChat()
    const { session, writeMessageExtra, saveChat, renderRecallCard } = makeSession(chat, [makeItem('CN0001')])
    const ok = await onPromptReady(session, 1)
    expect(ok).toBe(true)
    expect(writeMessageExtra).toHaveBeenCalledWith(1, RECALL_FIELD_PREFIX, expect.any(String))
    expect(writeMessageExtra).not.toHaveBeenCalledWith(1, OPENING_FIELD_PREFIX, expect.anything())
    expect(saveChat).toHaveBeenCalled()
    expect(renderRecallCard).toHaveBeenCalledWith(1)
    expect(chat[1]!.mes).toContain('CN0001')
  })

  it('recallEnabled=false 时既不写标记也不写召回字段', async () => {
    const chat = makeChat()
    const { session, writeMessageExtra, saveChat } = makeSession(chat, [makeItem('CN0001')], false)
    const ok = await onPromptReady(session, 1)
    expect(ok).toBe(true)
    expect(writeMessageExtra).not.toHaveBeenCalled()
    expect(saveChat).not.toHaveBeenCalled()
  })

  it('无纪要时静默：不弹 toast、不调召回 AI，只写 CN_OPENING 标记并保存', async () => {
    const chat = makeChat()
    const { session, writeMessageExtra, saveChat, recaller, getProgressNotifier } = makeSession(chat, [makeItem('CN0001')], true, false)
    const ok = await onPromptReady(session, 1)
    expect(ok).toBe(true)
    expect(recaller).not.toHaveBeenCalled()
    expect(getProgressNotifier).not.toHaveBeenCalled()
    expect(writeMessageExtra).toHaveBeenCalledWith(1, OPENING_FIELD_PREFIX, true)
    expect(saveChat).toHaveBeenCalled()
  })
})
