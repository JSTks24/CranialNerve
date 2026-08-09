import type { VectorConfig } from '@shared/types/config'
import { mergeAbort } from '@shared/abort'

export interface VectorCallOptions {
    signal?: AbortSignal
    timeoutMs?: number
}

export interface VectorGateway {
    embed(texts: string[], config: VectorConfig, options?: VectorCallOptions): Promise<number[][]>
    rerank(query: string, documents: string[], config: VectorConfig, options?: VectorCallOptions): Promise<number[]>
}

export function resolveApiEndpoint(endpoint: string, suffix: string): string {
    const trimmed = endpoint.trim().replace(/\/+$/, '')
    if (trimmed.endsWith(suffix)) {
        return trimmed
    }
    return `${trimmed}${suffix}`
}

export default function createVectorGateway(): VectorGateway {
    return {
        async embed(texts, config, options) {
            if (!config.embeddingEndpoint || !config.embeddingModel) {
                throw new Error('embedding 配置不完整')
            }
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            if (config.embeddingApiKey) {
                headers.Authorization = `Bearer ${config.embeddingApiKey}`
            }
            const merged = mergeAbort(options?.signal, options?.timeoutMs ?? 0)
            try {
                const res = await fetch(resolveApiEndpoint(config.embeddingEndpoint, '/embeddings'), {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ model: config.embeddingModel, input: texts }),
                    signal: merged.signal,
                })
                if (!res.ok) {
                    const detail = await res.text().catch(() => res.statusText)
                    throw new Error(`embedding 请求失败 ${res.status}: ${detail}`)
                }
                const data = (await res.json()) as { data?: Array<{ embedding?: unknown }> }
                if (!Array.isArray(data.data)) {
                    throw new Error('embedding 响应格式异常')
                }
                return data.data.map((d) => {
                    const emb = d.embedding
                    if (!Array.isArray(emb) || !emb.every((n) => typeof n === 'number')) {
                        return []
                    }
                    return emb
                })
            } finally {
                merged.cleanup()
            }
        },

        async rerank(query, documents, config, options) {
            if (!config.rerankEndpoint || !config.rerankModel) {
                return documents.map((_, i) => i)
            }
            const headers: Record<string, string> = { 'Content-Type': 'application/json' }
            if (config.rerankApiKey) {
                headers.Authorization = `Bearer ${config.rerankApiKey}`
            }
            const merged = mergeAbort(options?.signal, options?.timeoutMs ?? 0)
            try {
                const res = await fetch(resolveApiEndpoint(config.rerankEndpoint, '/rerank'), {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ model: config.rerankModel, query, documents }),
                    signal: merged.signal,
                })
                if (!res.ok) {
                    throw new Error(`rerank 请求失败: ${res.status} ${await res.text()}`)
                }
                const data = (await res.json()) as {
                    results?: Array<{ index?: number; relevance_score?: number }>
                }
                if (!Array.isArray(data.results)) {
                    return documents.map((_, i) => i)
                }
                return data.results
                    .map((r) => ({ index: r.index ?? 0, score: r.relevance_score ?? 0 }))
                    .sort((a, b) => b.score - a.score)
                    .map((r) => r.index)
            } finally {
                merged.cleanup()
            }
        },
    }
}
