import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

const mockState = vi.hoisted(() => ({ version: '1.0.0' }))

vi.mock('../src/shared/version', () => ({
  VERSION: mockState.version,
}))

vi.mock('../src/ui/toast', () => ({
  default: {
    info: vi.fn(),
  },
}))

async function freshCheckForUpdates(): Promise<void> {
  const mod = await import('../src/ui/update-check')
  return mod.checkForUpdates()
}

beforeEach(() => {
  mockState.version = '1.0.0'
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('checkForUpdates', () => {
  it('GitHub 有更新时 toast 提示', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v1.1.0' }) })))
    await freshCheckForUpdates()
    const toast = (await import('../src/ui/toast')).default
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect((toast.info as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain('v1.1.0')
  })

  it('版本相同或更旧时不提示', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v1.0.0' }) })))
    await freshCheckForUpdates()
    const toast = (await import('../src/ui/toast')).default
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('404 时静默', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })))
    await freshCheckForUpdates()
    const toast = (await import('../src/ui/toast')).default
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('fetch 抛错时静默不抛', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network')
    }))
    await expect(freshCheckForUpdates()).resolves.toBeUndefined()
    const toast = (await import('../src/ui/toast')).default
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('本地 dev 版本应跳过检查（shouldCheckVersion）', async () => {
    const { shouldCheckVersion } = await import('../src/ui/update-check')
    expect(shouldCheckVersion('0.0.0-dev')).toBe(false)
  })

  it('无法解析的版本应跳过检查（shouldCheckVersion）', async () => {
    const { shouldCheckVersion } = await import('../src/ui/update-check')
    expect(shouldCheckVersion('garbage')).toBe(false)
    expect(shouldCheckVersion('')).toBe(false)
  })

  it('正常版本应发起检查（shouldCheckVersion）', async () => {
    const { shouldCheckVersion } = await import('../src/ui/update-check')
    expect(shouldCheckVersion('1.2.3')).toBe(true)
    expect(shouldCheckVersion('0.1.0')).toBe(true)
  })

  it('同一页只检查一次', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ tag_name: 'v1.1.0' }) }))
    vi.stubGlobal('fetch', fetchMock)
    const { checkForUpdates } = await import('../src/ui/update-check')
    await checkForUpdates()
    await checkForUpdates()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
