import { afterEach, describe, expect, it, vi } from 'vitest'
import createEventGateway from '../src/db/gateways/event'

function stubHost(eventSource: Record<string, unknown>) {
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: {
      getContext: () => ({ eventSource }),
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('event gateway off 兼容', () => {
  it('宿主无 off 时降级 removeListener', () => {
    const removeListener = vi.fn()
    stubHost({ removeListener })
    const gw = createEventGateway()
    const handler = () => {}
    gw.off('evt', handler)
    expect(removeListener).toHaveBeenCalledWith('evt', handler)
  })

  it('宿主有 off 时优先 off', () => {
    const off = vi.fn()
    const removeListener = vi.fn()
    stubHost({ off, removeListener })
    const gw = createEventGateway()
    const handler = () => {}
    gw.off('evt', handler)
    expect(off).toHaveBeenCalledWith('evt', handler)
    expect(removeListener).not.toHaveBeenCalled()
  })

  it('off 不抛错（宿主两种方法都没有时静默）', () => {
    stubHost({})
    const gw = createEventGateway()
    expect(() => gw.off('evt', () => {})).not.toThrow()
  })

  it('on 透传宿主', () => {
    const on = vi.fn()
    stubHost({ on })
    const gw = createEventGateway()
    const handler = () => {}
    gw.on('evt', handler)
    expect(on).toHaveBeenCalledWith('evt', handler)
  })

  it('makeLast 缺失时降级 on', () => {
    const on = vi.fn()
    stubHost({ on })
    const gw = createEventGateway()
    const handler = () => {}
    gw.makeLast('evt', handler)
    expect(on).toHaveBeenCalledWith('evt', handler)
  })

  it('makeLast 存在时优先 makeLast', () => {
    const makeLast = vi.fn()
    const on = vi.fn()
    stubHost({ makeLast, on })
    const gw = createEventGateway()
    const handler = () => {}
    gw.makeLast('evt', handler)
    expect(makeLast).toHaveBeenCalledWith('evt', handler)
    expect(on).not.toHaveBeenCalled()
  })
})
