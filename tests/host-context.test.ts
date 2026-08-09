import { describe, expect, it } from 'vitest'
import { getStreamingProcessor } from '../src/db/gateways/host-context'

function stubHost(host: unknown) {
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: host,
  }
}

describe('getStreamingProcessor', () => {
  it('context 可用且带 streamingProcessor 时返回处理器', () => {
    const sp = { isStopped: true, isFinished: false }
    stubHost({ getContext: () => ({ streamingProcessor: sp }) })
    expect(getStreamingProcessor()).toBe(sp)
  })

  it('context 可用但无 streamingProcessor 时返回 undefined', () => {
    stubHost({ getContext: () => ({}) })
    expect(getStreamingProcessor()).toBeUndefined()
  })

  it('SillyTavern 不可用时不抛错返回 undefined', () => {
    stubHost(undefined)
    expect(getStreamingProcessor()).toBeUndefined()
  })

  it('getContext 抛错时不抛错返回 undefined', () => {
    stubHost({
      getContext: () => {
        throw new Error('boom')
      },
    })
    expect(getStreamingProcessor()).toBeUndefined()
  })
})
