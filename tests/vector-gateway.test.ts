import { describe, expect, it, vi, afterEach } from 'vitest'
import createVectorGateway from '../src/db/gateways/vector'
import type { VectorConfig } from '../src/shared/types/config'

const vectorConfig: VectorConfig = {
  embeddingEndpoint: 'http://e',
  embeddingApiKey: '',
  embeddingModel: 'm',
  embeddingBatchSize: 50,
  rerankEndpoint: 'http://r',
  rerankApiKey: '',
  rerankModel: 'rm'
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function hangingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      const sig = init?.signal
      if (sig?.aborted) {
        reject(sig.reason)
        return
      }
      sig?.addEventListener('abort', () => reject(sig.reason), { once: true })
    })
  })
}

describe('VectorGateway.embed', () => {
  it('配置不完整抛错', async () => {
    const gateway = createVectorGateway()
    const bad = { ...vectorConfig, embeddingEndpoint: '', embeddingModel: '' }
    await expect(gateway.embed(['x'], bad)).rejects.toThrow('embedding 配置不完整')
  })

  it('正常嵌入返回向量', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3] }] })))
    const gateway = createVectorGateway()
    const result = await gateway.embed(['a', 'b'], vectorConfig)
    expect(result).toEqual([[0.1, 0.2], [0.3]])
  })

  it('挂起端点超时后 reject AbortError', async () => {
    vi.stubGlobal('fetch', hangingFetch())
    const gateway = createVectorGateway()
    await expect(
      gateway.embed(['a'], vectorConfig, { timeoutMs: 30 })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('外部 abort 即时失败', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('cancelled', 'AbortError'))
    vi.stubGlobal('fetch', hangingFetch())
    const gateway = createVectorGateway()
    await expect(
      gateway.embed(['a'], vectorConfig, { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('timeoutMs=0 不设超时（∞）', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [{ embedding: [1] }] })))
    const gateway = createVectorGateway()
    const result = await gateway.embed(['a'], vectorConfig, { timeoutMs: 0 })
    expect(result).toEqual([[1]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('超时定时器被 cleanup（无泄漏）', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangingFetch())
    const gateway = createVectorGateway()
    const promise = gateway.embed(['a'], vectorConfig, { timeoutMs: 30000 })
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(30000)
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('脏 embedding 置空，非数组 data 抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: [
      { embedding: 'x' },
      { embedding: [1, 'a'] },
      { embedding: [0.1] }
    ] })))
    const gateway = createVectorGateway()
    expect(await gateway.embed(['a', 'b', 'c'], vectorConfig)).toEqual([[], [], [0.1]])

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ data: 'oops' })))
    await expect(gateway.embed(['a'], vectorConfig)).rejects.toThrow('embedding 响应格式异常')
  })

  it('HTTP 非 2xx 抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'down' }, 500)))
    const gateway = createVectorGateway()
    await expect(gateway.embed(['a'], vectorConfig)).rejects.toThrow('embedding 请求失败')
  })
})

describe('VectorGateway.rerank', () => {
  it('未配置 rerank 时返回恒等顺序', async () => {
    const gateway = createVectorGateway()
    const noRerank = { ...vectorConfig, rerankEndpoint: '', rerankModel: '' }
    const result = await gateway.rerank('q', ['a', 'b', 'c'], noRerank)
    expect(result).toEqual([0, 1, 2])
  })

  it('results 非数组时回退恒等顺序', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: 'oops' })))
    const gateway = createVectorGateway()
    expect(await gateway.rerank('q', ['a', 'b'], vectorConfig)).toEqual([0, 1])
  })

  it('按 relevance_score 降序返回 index', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: [
      { index: 2, relevance_score: 0.9 },
      { index: 0, relevance_score: 0.1 },
      { index: 1, relevance_score: 0.5 }
    ] })))
    const gateway = createVectorGateway()
    expect(await gateway.rerank('q', ['a', 'b', 'c'], vectorConfig)).toEqual([2, 1, 0])
  })

  it('挂起 rerank 端点超时后 reject', async () => {
    vi.stubGlobal('fetch', hangingFetch())
    const gateway = createVectorGateway()
    await expect(
      gateway.rerank('q', ['a'], vectorConfig, { timeoutMs: 30 })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
