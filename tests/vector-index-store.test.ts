import { describe, expect, it, vi } from 'vitest'
import createVectorIndexStore, { buildFingerprint, sanitizeChatTokenForFile } from '../src/core/chronicle/vector-index-store'
import { buildSearchableText } from '../src/core/chronicle/searchable-text'
import type { ChronicleEntry } from '../src/shared/types/worldbook'
import type { FileStorageGateway } from '../src/db/gateways/file-storage'
import type { VectorGateway } from '../src/db/gateways/vector'
import type { VectorConfig } from '../src/shared/types/config'

describe('sanitizeChatTokenForFile', () => {
  it('中文/空格/@ 等非法字符替换为 _', () => {
    expect(sanitizeChatTokenForFile('喧哗上等 - 2026-08-08@21h02m41s988ms')).toBe('_____-_2026-08-08_21h02m41s988ms')
  })

  it('纯安全字符原样保留', () => {
    expect(sanitizeChatTokenForFile('chat_001-abc')).toBe('chat_001-abc')
  })

  it('空串安全返回空串', () => {
    expect(sanitizeChatTokenForFile('')).toBe('')
  })
})

function entry(key: string, summary = '', location = ''): ChronicleEntry {
  return { key, content: { summary, location } }
}

function makeFileStorage(initial: string | null = null): FileStorageGateway & {
  saved: string[]
} {
  let stored = initial
  const saved: string[] = []
  const fs = {
    saved,
    async save(_name: string, content: string) {
      stored = content
      saved.push(content)
    },
    async read(_name: string) {
      return stored
    },
    async delete(_name: string) {
      stored = null
    }
  }
  return fs as FileStorageGateway & { saved: string[] }
}

const vectorConfig: VectorConfig = {
  embeddingEndpoint: 'http://e',
  embeddingApiKey: '',
  embeddingModel: 'm',
  embeddingBatchSize: 50,
  rerankEndpoint: '',
  rerankApiKey: '',
  rerankModel: ''
}

function makeVector(): VectorGateway {
  return {
    embed: vi.fn(async (texts: string[]) => texts.map((_, i) => [i, i + 0.1])),
    rerank: vi.fn(async () => [])
  }
}

describe('buildFingerprint', () => {
  it('相同内容相同 fingerprint', () => {
    expect(buildFingerprint(entry('k1', 's', 'l'))).toBe(buildFingerprint(entry('k1', 's', 'l')))
  })
  it('不同 summary 不同 fingerprint', () => {
    expect(buildFingerprint(entry('k1', 's1', 'l'))).not.toBe(buildFingerprint(entry('k1', 's2', 'l')))
  })
  it('不同 importantWord 不同 fingerprint', () => {
    const e1: ChronicleEntry = { key: 'k1', content: { summary: 's', location: 'l', importantWord: 'd1' } }
    const e2: ChronicleEntry = { key: 'k1', content: { summary: 's', location: 'l', importantWord: 'd2' } }
    expect(buildFingerprint(e1)).not.toBe(buildFingerprint(e2))
  })
})

describe('VectorIndexStore ensureVectors', () => {
  it('首次全量 embed 并持久化', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors(
      'tok',
      [entry('k1', 's1'), entry('k2', 's2')],
      vector,
      vectorConfig
    )
    expect(index.entries).toHaveLength(2)
    expect(vector.embed).toHaveBeenCalledTimes(1)
    expect(fs.saved).toHaveLength(1)
  })

  it('未变更的条目复用向量，不重复 embed', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', [entry('k1', 's1'), entry('k2', 's2')], vector, vectorConfig)
    const embedCalls = (vector.embed as ReturnType<typeof vi.fn>).mock.calls.length
    await store.ensureVectors('tok', [entry('k1', 's1'), entry('k2', 's2')], vector, vectorConfig)
    expect((vector.embed as ReturnType<typeof vi.fn>).mock.calls.length).toBe(embedCalls)
  })

  it('变更的条目重新 embed', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    await store.ensureVectors('tok', [entry('k1', 's1-changed')], vector, vectorConfig)
    expect((vector.embed as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
  })

  it('已删除的条目从索引移除', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', [entry('k1'), entry('k2')], vector, vectorConfig)
    const index = await store.ensureVectors('tok', [entry('k1')], vector, vectorConfig)
    expect(index.entries).toHaveLength(1)
    expect(index.entries[0]?.key).toBe('k1')
  })

  it('新增条目增量 embed', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    const index = await store.ensureVectors(
      'tok',
      [entry('k1', 's1'), entry('k2', 's2')],
      vector,
      vectorConfig
    )
    expect(index.entries).toHaveLength(2)
    expect((vector.embed as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
  })

  it('importantWord 变化触发重新 embed', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', [entry('k1', 's1', 'l')], vector, vectorConfig)
    await store.ensureVectors(
      'tok',
      [{ key: 'k1', content: { summary: 's1', location: 'l', importantWord: 'd' } }],
      vector,
      vectorConfig
    )
    expect((vector.embed as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2)
  })

  it('INDEX_VERSION 不匹配触发全量重建', async () => {
    const oldIndex = JSON.stringify({
      version: 2,
      chatToken: 'tok',
      entries: [{ key: 'k1', fingerprint: 'x', vector: [1, 2] }]
    })
    const fs = makeFileStorage(oldIndex)
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(index.version).toBe(4)
    expect(vector.embed).toHaveBeenCalledTimes(1)
    expect(index.entries[0]?.vector).toEqual([0, 0.1])
  })

  it('embed 返回空向量时不写缓存，下次调用重新 embed（3.3 修复）', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    vector.embed = vi.fn(async () => [] as number[][])
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(index.entries).toHaveLength(0)
    vector.embed = makeVector().embed
    const index2 = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(index2.entries).toHaveLength(1)
    expect(index2.entries[0]!.vector).toEqual([0, 0.1])
  })

  it('embed 抛错时不写缓存，下次调用重新尝试（3.3 修复）', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    vector.embed = vi.fn(async () => { throw new Error('embed down') })
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(index.entries).toHaveLength(0)
    vector.embed = makeVector().embed
    const index2 = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(index2.entries).toHaveLength(1)
  })
})

describe('buildSearchableText', () => {
  it('拼接 summary/location/importantWord', () => {
    const e: ChronicleEntry = { key: 'k1', content: { summary: 's', location: 'l', importantWord: 'd' } }
    expect(buildSearchableText(e)).toBe('s\nl\nd')
  })
  it('跳过空字段', () => {
    const e: ChronicleEntry = { key: 'k1', content: { summary: 's', location: '', importantWord: undefined } }
    expect(buildSearchableText(e)).toBe('s')
  })
  it('全空回退到 key', () => {
    const e: ChronicleEntry = { key: 'k1', content: {} }
    expect(buildSearchableText(e)).toBe('k1')
  })
})

describe('buildFingerprint 分隔歧义', () => {
  it('location 与 importantWord 内容互换不产生相同指纹', () => {
    const e1: ChronicleEntry = { key: 'k1', content: { summary: 'a b', location: 'c', importantWord: '' } }
    const e2: ChronicleEntry = { key: 'k1', content: { summary: 'a', location: 'b c', importantWord: '' } }
    expect(buildFingerprint(e1)).not.toBe(buildFingerprint(e2))
  })
})

describe('VectorIndexStore migrate', () => {
  function makeMapStorage(initial?: Record<string, string>): FileStorageGateway & { ops: string[] } {
    const map = new Map<string, string>(Object.entries(initial ?? {}))
    const ops: string[] = []
    const fs = {
      ops,
      async save(name: string, content: string) {
        map.set(name, content)
        ops.push(`save:${name}`)
      },
      async read(name: string) {
        return map.get(name) ?? null
      },
      async delete(name: string) {
        map.delete(name)
        ops.push(`delete:${name}`)
      }
    }
    return fs as FileStorageGateway & { ops: string[] }
  }

  it('正常迁移：改 chatToken 写新删旧', async () => {
    const fs = makeMapStorage({ 'CN_chronicle_index_old.json': JSON.stringify({ version: 4, chatToken: 'old', entries: [] }) })
    const store = createVectorIndexStore(fs)
    await store.migrate('old', 'new')
    expect(fs.ops).toContain('save:CN_chronicle_index_new.json')
    expect(fs.ops).toContain('delete:CN_chronicle_index_old.json')
    const migrated = JSON.parse((await fs.read('CN_chronicle_index_new.json')) ?? '{}') as { chatToken: string }
    expect(migrated.chatToken).toBe('new')
  })

  it('目标索引已存在时只删旧', async () => {
    const fs = makeMapStorage({
      'CN_chronicle_index_old.json': JSON.stringify({ version: 4, chatToken: 'old', entries: [] }),
      'CN_chronicle_index_new.json': JSON.stringify({ version: 4, chatToken: 'new', entries: [] })
    })
    const store = createVectorIndexStore(fs)
    await store.migrate('old', 'new')
    expect(fs.ops).toEqual(['delete:CN_chronicle_index_old.json'])
  })

  it('无旧索引时无操作', async () => {
    const fs = makeMapStorage({})
    const store = createVectorIndexStore(fs)
    await store.migrate('old', 'new')
    expect(fs.ops).toEqual([])
  })

  it('同名短路', async () => {
    const fs = makeMapStorage({ 'CN_chronicle_index_old.json': '{}' })
    const store = createVectorIndexStore(fs)
    await store.migrate('old', 'old')
    expect(fs.ops).toEqual([])
  })
})

describe('VectorIndexStore 模型变更重建（V2）', () => {
  it('换 embeddingModel 触发全量重建', async () => {
    const oldIndex = JSON.stringify({
      version: 4,
      chatToken: 'tok',
      embeddingModel: 'old-m',
      embeddingEndpoint: 'http://e',
      entries: [{ key: 'k1', fingerprint: 'x', vector: [1, 2] }]
    })
    const fs = makeFileStorage(oldIndex)
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(vector.embed).toHaveBeenCalledTimes(1)
    expect(index.embeddingModel).toBe('m')
    expect(index.version).toBe(4)
  })

  it('换 embeddingEndpoint 触发全量重建', async () => {
    const oldIndex = JSON.stringify({
      version: 4,
      chatToken: 'tok',
      embeddingModel: 'm',
      embeddingEndpoint: 'http://old-e',
      entries: [{ key: 'k1', fingerprint: 'x', vector: [1, 2] }]
    })
    const fs = makeFileStorage(oldIndex)
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(vector.embed).toHaveBeenCalledTimes(1)
    expect(index.embeddingEndpoint).toBe('http://e')
  })

  it('模型未变且指纹匹配时不重建', async () => {
    const oldIndex = JSON.stringify({
      version: 4,
      chatToken: 'tok',
      embeddingModel: 'm',
      embeddingEndpoint: 'http://e',
      entries: [{ key: 'k1', fingerprint: buildFingerprint(entry('k1', 's1')), vector: [7, 8] }]
    })
    const fs = makeFileStorage(oldIndex)
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, vectorConfig)
    expect(vector.embed).not.toHaveBeenCalled()
    expect(index.entries[0]?.vector).toEqual([7, 8])
  })

  it('config 为空时不触发重建', async () => {
    const emptyConfig: VectorConfig = {
      embeddingEndpoint: '',
      embeddingApiKey: '',
      embeddingModel: '',
      embeddingBatchSize: 50,
      rerankEndpoint: '',
      rerankApiKey: '',
      rerankModel: ''
    }
    const oldIndex = JSON.stringify({
      version: 4,
      chatToken: 'tok',
      embeddingModel: 'm',
      embeddingEndpoint: 'http://e',
      entries: [{ key: 'k1', fingerprint: buildFingerprint(entry('k1', 's1')), vector: [7, 8] }]
    })
    const fs = makeFileStorage(oldIndex)
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1')], vector, emptyConfig)
    expect(vector.embed).not.toHaveBeenCalled()
    expect(index.entries[0]?.vector).toEqual([7, 8])
  })
})

describe('VectorIndexStore 分批 embed（V4）', () => {
  function manyEntries(count: number): ChronicleEntry[] {
    return Array.from({ length: count }, (_, i) => entry(`k${i}`, `s${i}`))
  }

  it('51 条默认分批 2 次（50+1）', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    await store.ensureVectors('tok', manyEntries(51), vector, vectorConfig)
    const calls = (vector.embed as ReturnType<typeof vi.fn>).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]![0]).toHaveLength(50)
    expect(calls[1]![0]).toHaveLength(1)
  })

  it('自定义 batchSize=20 分 3 次', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const config = { ...vectorConfig, embeddingBatchSize: 20 }
    await store.ensureVectors('tok', manyEntries(51), vector, config)
    const calls = (vector.embed as ReturnType<typeof vi.fn>).mock.calls
    expect(calls).toHaveLength(3)
    expect(calls[0]![0]).toHaveLength(20)
    expect(calls[1]![0]).toHaveLength(20)
    expect(calls[2]![0]).toHaveLength(11)
  })

  it('无效 batchSize 回退默认 50', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const config = { ...vectorConfig, embeddingBatchSize: 999 }
    await store.ensureVectors('tok', manyEntries(51), vector, config)
    const calls = (vector.embed as ReturnType<typeof vi.fn>).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]![0]).toHaveLength(50)
  })

  it('单批失败不影响其它批', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    vector.embed = vi.fn(async (texts: string[]) => {
      if ((texts as string[]).length === 50) {
        throw new Error('batch down')
      }
      return (texts as string[]).map((_, i) => [i, i + 0.1])
    })
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', manyEntries(51), vector, vectorConfig)
    expect(index.entries).toHaveLength(1)
    expect(index.entries[0]?.key).toBe('k50')
  })

  it('已中止 signal 快速失败，不调用 embed', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    const store = createVectorIndexStore(fs)
    const controller = new AbortController()
    controller.abort()
    await expect(
      store.ensureVectors('tok', manyEntries(10), vector, vectorConfig, { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(vector.embed).not.toHaveBeenCalled()
  })
})

describe('VectorIndexStore 脏向量过滤（V6）', () => {
  it('混合返回只写入合法向量', async () => {
    const fs = makeFileStorage()
    const vector = makeVector()
    vector.embed = vi.fn(async () => [null as unknown as number[], [0.1]] as number[][])
    const store = createVectorIndexStore(fs)
    const index = await store.ensureVectors('tok', [entry('k1', 's1'), entry('k2', 's2')], vector, vectorConfig)
    expect(index.entries).toHaveLength(1)
    expect(index.entries[0]?.key).toBe('k2')
    expect(index.entries[0]?.vector).toEqual([0.1])
  })
})
