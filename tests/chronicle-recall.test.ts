import { describe, expect, it, vi } from 'vitest'
import createChronicleRecaller, { getRecentKeys, prefilterByVector } from '../src/core/chronicle'
import type { RecallContext } from '../src/core/chronicle'
import type { ChronicleEntry } from '../src/shared/types/worldbook'
import type { VectorGateway } from '../src/db/gateways/vector'
import type { VectorIndexStore } from '../src/core/chronicle/vector-index-store'
import type { AiGateway } from '../src/db/gateways/ai'

function entry(key: string, timeStart?: string): ChronicleEntry {
  return { key, timeStart, content: { summary: `s-${key}`, location: 'l', importantWord: 'w' } }
}

function makeCtx(overrides: Partial<RecallContext> = {}): RecallContext {
  return {
    clientConfig: { baseURL: 'http://x', apiKey: '' },
    params: { model: 'm' },
    recallSegments: [],
    userMessage: '我们去王城看看封锁是怎么回事吧',
    currentTime: '2024-03-15T10:00',
    vectorEnabled: true,
    vectorConfig: {
      embeddingEndpoint: 'http://e',
      embeddingApiKey: '',
      embeddingModel: 'm',
      embeddingBatchSize: 50,
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: ''
    },
    chatToken: 'tok',
    recallCandidateCount: 50,
    recallRecentFixedInjectCount: 5,
    recallMinScore: 0.45,
    ...overrides
  }
}

function makeVector(): VectorGateway & { embed: ReturnType<typeof vi.fn>; rerank: ReturnType<typeof vi.fn> } {
  return {
    embed: vi.fn(async () => [] as number[][]),
    rerank: vi.fn(async () => [])
  } as unknown as VectorGateway & { embed: ReturnType<typeof vi.fn>; rerank: ReturnType<typeof vi.fn> }
}

function makeIndexStore(): VectorIndexStore & { ensureVectors: ReturnType<typeof vi.fn> } {
  return {
    load: vi.fn(async () => ({ version: 4, chatToken: 'tok', entries: [] })),
    save: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    migrate: vi.fn(async () => {}),
    ensureVectors: vi.fn(async () => ({ version: 4, chatToken: 'tok', entries: [] }))
  } as unknown as VectorIndexStore & { ensureVectors: ReturnType<typeof vi.fn> }
}

function makeAi(keys: string[]): AiGateway {
  return {
    chatCompletion: vi.fn(async () => JSON.stringify({ keys }))
  } as unknown as AiGateway
}

describe('getRecentKeys（T7）', () => {
  it('有时间者降序在前，无时间者原序补位', () => {
    const entries = [entry('k1', '2024-03-01'), entry('k2'), entry('k3', '2024-03-02'), entry('k4')]
    expect(getRecentKeys(entries, 3)).toEqual(['k3', 'k1', 'k2'])
  })

  it('全部无时间时按原序取前 N 条', () => {
    const entries = [entry('k1'), entry('k2'), entry('k3')]
    expect(getRecentKeys(entries, 2)).toEqual(['k1', 'k2'])
  })

  it('count<=0 或空返回空', () => {
    expect(getRecentKeys([entry('k1', '2024-03-01')], 0)).toEqual([])
    expect(getRecentKeys([], 5)).toEqual([])
  })

  it('纯日期按本地午夜参与排序（混帧一致）', () => {
    const entries = [entry('k1', '2024-03-15'), entry('k2', '2024-03-15T23:00')]
    expect(getRecentKeys(entries, 2)).toEqual(['k2', 'k1'])
  })
})

describe('recall 配置检查提前（V8）', () => {
  it('vectorEnabled 但 endpoint 空时不调 ensureVectors', async () => {
    const entries = [entry('k1', '2024-03-01')]
    const ai = makeAi([])
    const vector = makeVector()
    const indexStore = makeIndexStore()
    const recaller = createChronicleRecaller(ai, async () => entries, vector, indexStore)
    const ctx = makeCtx({ vectorConfig: { ...makeCtx().vectorConfig, embeddingEndpoint: '' } })
    await recaller.recall(ctx)
    expect(indexStore.ensureVectors).not.toHaveBeenCalled()
    expect(vector.embed).not.toHaveBeenCalled()
  })

  it('配置齐全时调用 ensureVectors 并透传 signal/timeoutMs', async () => {
    const entries = [entry('k1', '2024-03-01')]
    const ai = makeAi([])
    const vector = makeVector()
    const indexStore = makeIndexStore()
    const recaller = createChronicleRecaller(ai, async () => entries, vector, indexStore)
    const controller = new AbortController()
    const ctx = makeCtx({
      signal: controller.signal,
      callOptions: { timeoutMs: 12000, scene: 'chronicle-recall' }
    })
    await recaller.recall(ctx)
    expect(indexStore.ensureVectors).toHaveBeenCalledTimes(1)
    const args = (indexStore.ensureVectors as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(args[4]).toEqual({ signal: controller.signal, timeoutMs: 12000 })
  })
})

describe('prefilterByVector 中止语义（V1）', () => {
  it('已中止 signal 时 embed 错误向上抛', async () => {
    const vector = makeVector()
    vector.embed.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'))
    const controller = new AbortController()
    controller.abort()
    const ctx = makeCtx({ signal: controller.signal })
    await expect(
      prefilterByVector(vector, ctx, [entry('k1', '2024-03-01')], { version: 4, chatToken: 'tok', entries: [] })
    ).rejects.toBeInstanceOf(DOMException)
  })

  it('未中止时 embed 错误降级返回全部', async () => {
    const vector = makeVector()
    vector.embed.mockRejectedValueOnce(new Error('embed down'))
    const ctx = makeCtx()
    const all = [entry('k1', '2024-03-01')]
    await expect(prefilterByVector(vector, ctx, all, { version: 4, chatToken: 'tok', entries: [] })).resolves.toBe(all)
  })
})

describe('prefilterByVector 透传与 rerank（V1/V5）', () => {
  it('embed 与 rerank 收到 signal 与 timeoutMs', async () => {
    const vector = makeVector()
    vector.embed.mockResolvedValueOnce([[1, 0]])
    vector.rerank.mockResolvedValueOnce([0])
    const controller = new AbortController()
    const ctx = makeCtx({
      signal: controller.signal,
      callOptions: { timeoutMs: 8000 },
      vectorConfig: {
        ...makeCtx().vectorConfig,
        rerankEndpoint: 'http://r',
        rerankModel: 'rm'
      },
      recallMinScore: 0
    })
    const index = { version: 4, chatToken: 'tok', entries: [{ key: 'k1', fingerprint: 'f', vector: [1, 0] }] }
    await prefilterByVector(vector, ctx, [entry('k1', '2024-03-01')], index)
    const embedOptions = (vector.embed as ReturnType<typeof vi.fn>).mock.calls[0]![2]
    expect(embedOptions).toEqual({ signal: controller.signal, timeoutMs: 8000 })
    const rerankOptions = (vector.rerank as ReturnType<typeof vi.fn>).mock.calls[0]![3]
    expect(rerankOptions).toEqual({ signal: controller.signal, timeoutMs: 8000 })
  })

  it('rerank 结果去重并过滤越界 index', async () => {
    const vector = makeVector()
    vector.embed.mockResolvedValueOnce([[1, 0]])
    vector.rerank.mockResolvedValueOnce([0, 0, 5, 1])
    const ctx = makeCtx({
      vectorConfig: {
        ...makeCtx().vectorConfig,
        rerankEndpoint: 'http://r',
        rerankModel: 'rm'
      },
      recallMinScore: 0
    })
    const all = [entry('k0'), entry('k1'), entry('k2')]
    const index = {
      version: 4,
      chatToken: 'tok',
      entries: [
        { key: 'k0', fingerprint: 'f', vector: [1, 0] },
        { key: 'k1', fingerprint: 'f', vector: [1, 0] },
        { key: 'k2', fingerprint: 'f', vector: [1, 0] }
      ]
    }
    const result = await prefilterByVector(vector, ctx, all, index)
    expect(result.map((e) => e.key)).toEqual(['k0', 'k1'])
  })

  it('候选为空时不发起 rerank', async () => {
    const vector = makeVector()
    vector.embed.mockResolvedValueOnce([[1, 0]])
    const ctx = makeCtx({
      vectorConfig: {
        ...makeCtx().vectorConfig,
        rerankEndpoint: 'http://r',
        rerankModel: 'rm'
      },
      recallMinScore: 0.99
    })
    const all = [entry('k0', '2024-03-01')]
    const index = { version: 4, chatToken: 'tok', entries: [{ key: 'k0', fingerprint: 'f', vector: [0, 1] }] }
    await prefilterByVector(vector, ctx, all, index)
    expect(vector.rerank).not.toHaveBeenCalled()
  })

  it('未配置 rerank 时不调用', async () => {
    const vector = makeVector()
    vector.embed.mockResolvedValueOnce([[1, 0]])
    const ctx = makeCtx({ recallMinScore: 0 })
    const all = [entry('k0', '2024-03-01')]
    const index = { version: 4, chatToken: 'tok', entries: [{ key: 'k0', fingerprint: 'f', vector: [1, 0] }] }
    await prefilterByVector(vector, ctx, all, index)
    expect(vector.rerank).not.toHaveBeenCalled()
  })
})

describe('prefilterByVector 向量关 BM25 兜底', () => {
  it('全量不超过候选池时原样返回', async () => {
    const vector = makeVector()
    const ctx = makeCtx({ vectorEnabled: false, recallCandidateCount: 50 })
    const all = [entry('k1', '2024-03-01')]
    await expect(prefilterByVector(vector, ctx, all, { version: 4, chatToken: 'tok', entries: [] })).resolves.toBe(all)
    expect(vector.embed).not.toHaveBeenCalled()
  })

  it('全量超过候选池时 BM25 预筛到候选池上限（不调 embed）', async () => {
    const vector = makeVector()
    const ctx = makeCtx({ vectorEnabled: false, recallCandidateCount: 10 })
    const all = Array.from({ length: 30 }, (_, i) => entry(`k${i}`, `2024-03-${String((i % 15) + 1).padStart(2, '0')}`))
    const result = await prefilterByVector(vector, ctx, all, { version: 4, chatToken: 'tok', entries: [] })
    expect(vector.embed).not.toHaveBeenCalled()
    expect(result.length).toBeLessThanOrEqual(10)
    expect(result.length).toBeGreaterThan(0)
  })

  it('BM25 无命中时兜底返回最近候选池条', async () => {
    const vector = makeVector()
    const ctx = makeCtx({ vectorEnabled: false, recallCandidateCount: 10, userMessage: 'zzzqqqxxx' })
    const all = Array.from({ length: 30 }, (_, i) => entry(`k${i}`, `2024-03-${String((i % 15) + 1).padStart(2, '0')}`))
    const result = await prefilterByVector(vector, ctx, all, { version: 4, chatToken: 'tok', entries: [] })
    expect(result).toHaveLength(10)
  })

  it('embedding 未配置时也走 BM25 兜底', async () => {
    const vector = makeVector()
    const ctx = makeCtx({
      vectorConfig: { ...makeCtx().vectorConfig, embeddingEndpoint: '', embeddingModel: '' },
      recallCandidateCount: 5
    })
    const all = Array.from({ length: 20 }, (_, i) => entry(`k${i}`, `2024-03-01`))
    const result = await prefilterByVector(vector, ctx, all, { version: 4, chatToken: 'tok', entries: [] })
    expect(vector.embed).not.toHaveBeenCalled()
    expect(result.length).toBeLessThanOrEqual(5)
  })
})

describe('recall 保底必进（mergedKeys 保底前置）', () => {
  it('AI 选出的 keys 与保底合并后保底在前（slice 截断时保底不被挤）', async () => {
    const entries = Array.from({ length: 10 }, (_, i) => entry(`k${i}`, `2024-03-${String((i % 15) + 1).padStart(2, '0')}`))
    const ai = makeAi(['k0', 'k1', 'k2'])
    const vector = makeVector()
    const indexStore = makeIndexStore()
    const recaller = createChronicleRecaller(ai, async () => entries, vector, indexStore)
    const ctx = makeCtx({
      vectorEnabled: false,
      recallCandidateCount: 50,
      recallRecentFixedInjectCount: 3
    })
    const items = await recaller.recall(ctx)
    const itemKeys = items.map((it) => it.key)
    expect(itemKeys.slice(0, 3)).toEqual(['k9', 'k8', 'k7'])
    expect(itemKeys).toEqual(expect.arrayContaining(['k0', 'k1', 'k2']))
  })

  it('保底与 AI 选出重叠时去重且保底在前', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => entry(`k${i}`, `2024-03-0${i + 1}`))
    const ai = makeAi(['k4', 'k3'])
    const vector = makeVector()
    const indexStore = makeIndexStore()
    const recaller = createChronicleRecaller(ai, async () => entries, vector, indexStore)
    const ctx = makeCtx({
      vectorEnabled: false,
      recallCandidateCount: 50,
      recallRecentFixedInjectCount: 2
    })
    const items = await recaller.recall(ctx)
    const itemKeys = items.map((it) => it.key)
    expect(itemKeys).toEqual(['k4', 'k3'])
  })
})
