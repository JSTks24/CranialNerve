import { describe, expect, it, vi, afterEach } from 'vitest'
import { mergeAbort } from '../src/shared/abort'

afterEach(() => {
  vi.useRealTimers()
})

describe('mergeAbort', () => {
  it('timeoutMs>0 超时触发 abort（AbortError）', async () => {
    vi.useFakeTimers()
    const merged = mergeAbort(undefined, 30)
    expect(merged.signal.aborted).toBe(false)
    vi.advanceTimersByTime(30)
    expect(merged.signal.aborted).toBe(true)
    expect((merged.signal.reason as DOMException).name).toBe('AbortError')
    merged.cleanup()
  })

  it('外部 signal abort 传播', () => {
    const controller = new AbortController()
    const merged = mergeAbort(controller.signal, 0)
    expect(merged.signal.aborted).toBe(false)
    controller.abort(new DOMException('cancelled', 'AbortError'))
    expect(merged.signal.aborted).toBe(true)
    merged.cleanup()
  })

  it('已 abort 输入立即传播', () => {
    const controller = new AbortController()
    controller.abort()
    const merged = mergeAbort(controller.signal, 10000)
    expect(merged.signal.aborted).toBe(true)
    merged.cleanup()
  })

  it('cleanup 清除定时器', () => {
    vi.useFakeTimers()
    const merged = mergeAbort(undefined, 10000)
    expect(vi.getTimerCount()).toBe(1)
    merged.cleanup()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('timeoutMs<=0 不设定时器', () => {
    vi.useFakeTimers()
    const merged = mergeAbort(undefined, 0)
    expect(vi.getTimerCount()).toBe(0)
    merged.cleanup()
  })

  it('cleanup 后超时不再触发', () => {
    vi.useFakeTimers()
    const merged = mergeAbort(undefined, 30)
    merged.cleanup()
    vi.advanceTimersByTime(100)
    expect(merged.signal.aborted).toBe(false)
  })

  it('cleanup 后外部 signal abort 不再传播（H5 修复）', () => {
    const controller = new AbortController()
    const merged = mergeAbort(controller.signal, 0)
    merged.cleanup()
    controller.abort()
    expect(merged.signal.aborted).toBe(false)
  })

  it('cleanup 幂等且不抛错', () => {
    const controller = new AbortController()
    const merged = mergeAbort(controller.signal, 0)
    merged.cleanup()
    expect(() => merged.cleanup()).not.toThrow()
  })
})
