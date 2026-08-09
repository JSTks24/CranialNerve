import { describe, expect, it } from 'vitest'
import { combineSignals } from '../src/core/table/fill-orchestrator'

describe('combineSignals（3.2 修复：会话级中断信号与用户终止信号合并）', () => {
  it('无信号时返回空 handle 且 dispose 不抛错', () => {
    const h1 = combineSignals()
    expect(h1.signal).toBeUndefined()
    expect(() => h1.dispose()).not.toThrow()
    const h2 = combineSignals(undefined, undefined)
    expect(h2.signal).toBeUndefined()
    h2.dispose()
  })

  it('单个信号原样返回', () => {
    const a = new AbortController()
    const h = combineSignals(a.signal)
    expect(h.signal).toBe(a.signal)
    h.dispose()
  })

  it('任一输入信号 abort 后合并信号 abort', () => {
    const a = new AbortController()
    const b = new AbortController()
    const h = combineSignals(a.signal, b.signal)
    expect(h.signal!.aborted).toBe(false)
    a.abort()
    expect(h.signal!.aborted).toBe(true)
    h.dispose()
  })

  it('输入信号已 abort 时合并信号立即 abort', () => {
    const a = new AbortController()
    a.abort()
    const h = combineSignals(a.signal, new AbortController().signal)
    expect(h.signal!.aborted).toBe(true)
    h.dispose()
  })

  it('第二个信号 abort 也能传播', () => {
    const a = new AbortController()
    const b = new AbortController()
    const h = combineSignals(a.signal, b.signal)
    b.abort()
    expect(h.signal!.aborted).toBe(true)
    h.dispose()
  })

  it('dispose 后源信号 abort 不再传播（H5 修复）', () => {
    const a = new AbortController()
    const b = new AbortController()
    const h = combineSignals(a.signal, b.signal)
    h.dispose()
    a.abort()
    expect(h.signal!.aborted).toBe(false)
  })

  it('dispose 幂等可重复调用', () => {
    const a = new AbortController()
    const b = new AbortController()
    const h = combineSignals(a.signal, b.signal)
    h.dispose()
    expect(() => h.dispose()).not.toThrow()
  })
})
