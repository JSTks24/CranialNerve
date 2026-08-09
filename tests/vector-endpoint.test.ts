import { describe, expect, it } from 'vitest'
import { resolveApiEndpoint } from '../src/db/gateways/vector'

describe('resolveApiEndpoint', () => {
  it('baseURL 自动拼后缀', () => {
    expect(resolveApiEndpoint('https://api.openai.com/v1', '/embeddings')).toBe('https://api.openai.com/v1/embeddings')
    expect(resolveApiEndpoint('https://api.example.com/v1', '/rerank')).toBe('https://api.example.com/v1/rerank')
  })

  it('已带后缀不重复拼', () => {
    expect(resolveApiEndpoint('https://api.openai.com/v1/embeddings', '/embeddings')).toBe('https://api.openai.com/v1/embeddings')
    expect(resolveApiEndpoint('https://api.example.com/v1/rerank', '/rerank')).toBe('https://api.example.com/v1/rerank')
  })

  it('尾部斜杠先去除再判断', () => {
    expect(resolveApiEndpoint('https://api.openai.com/v1/', '/embeddings')).toBe('https://api.openai.com/v1/embeddings')
    expect(resolveApiEndpoint('https://api.openai.com/v1/embeddings/', '/embeddings')).toBe('https://api.openai.com/v1/embeddings')
  })

  it('前后空格先去除', () => {
    expect(resolveApiEndpoint('  https://api.openai.com/v1  ', '/embeddings')).toBe('https://api.openai.com/v1/embeddings')
  })
})
