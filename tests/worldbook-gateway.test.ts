import { afterEach, describe, expect, it, vi } from 'vitest'
import createWorldbookGateway from '../src/db/gateways/worldbook'

function stubHost() {
  const updateWorldInfoList = vi.fn(async () => {})
  const saveWorldInfo = vi.fn(async () => {})
  const loadWorldInfo = vi.fn(async () => ({ entries: {} }))
  const getWorldInfoNames = vi.fn(() => [] as string[])
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({}),
  }) as unknown as Response)
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: {
      getContext: () => ({
        characterId: 0,
        characters: [{ data: { extensions: {} } }],
        chatMetadata: {},
        saveWorldInfo,
        updateWorldInfoList,
        loadWorldInfo,
        getWorldInfoNames,
      }),
    },
  }
  vi.stubGlobal('fetch', fetchMock)
  return { saveWorldInfo, updateWorldInfoList, loadWorldInfo, getWorldInfoNames, fetchMock }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('loadLorebook position 归一化', () => {
  it('酒馆返回字符串 position 时归一化为数字', async () => {
    const { loadWorldInfo } = stubHost()
    loadWorldInfo.mockResolvedValue({
      entries: {
        1: { uid: 1, key: ['k'], content: 'c', comment: '', constant: false, selective: false, position: 'at_depth_as_system', role: 0, depth: 2, order: 1, displayIndex: 1, disable: false }
      }
    })
    const gw = createWorldbookGateway()
    const data = await gw.loadLorebook('x')
    expect(data.entries['1']!.position).toBe(4)
  })

  it('书不存在时抛错', async () => {
    const { loadWorldInfo } = stubHost()
    loadWorldInfo.mockResolvedValue(null as never)
    const gw = createWorldbookGateway()
    await expect(gw.loadLorebook('x')).rejects.toThrow()
  })
})

describe('deleteWorldbook 调 REST 并刷新列表', () => {
  it('POST /api/worldinfo/delete 后刷新列表', async () => {
    const { fetchMock, updateWorldInfoList } = stubHost()
    const gw = createWorldbookGateway()
    await gw.deleteWorldbook('CN_Data_old')
    expect(fetchMock).toHaveBeenCalledWith('/api/worldinfo/delete', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ name: 'CN_Data_old' }),
    }))
    expect(updateWorldInfoList).toHaveBeenCalled()
  })

  it('删除失败仍刷新列表（finally）', async () => {
    const { fetchMock, updateWorldInfoList } = stubHost()
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as unknown as Response)
    const gw = createWorldbookGateway()
    await expect(gw.deleteWorldbook('x')).rejects.toThrow()
    expect(updateWorldInfoList).toHaveBeenCalled()
  })
})

describe('listWorldbookNames 透传', () => {
  it('返回宿主 getWorldInfoNames', async () => {
    const { getWorldInfoNames } = stubHost()
    getWorldInfoNames.mockReturnValue(['a', 'b'])
    const gw = createWorldbookGateway()
    expect(gw.listWorldbookNames()).toEqual(['a', 'b'])
  })
})

describe('refreshWorldInfoList 透传', () => {
  it('调用宿主 updateWorldInfoList', async () => {
    const { updateWorldInfoList } = stubHost()
    const gw = createWorldbookGateway()
    await gw.refreshWorldInfoList()
    expect(updateWorldInfoList).toHaveBeenCalled()
  })
})

describe('getCurrentCharLorebookName 只读角色书', () => {
  it('角色 extensions.world 存在时返回书名', async () => {
    stubHost()
    ;(globalThis as unknown as { window: unknown }).window = {
      SillyTavern: {
        getContext: () => ({
          characterId: 0,
          characters: [{ data: { extensions: { world: 'char_book' } } }],
          chatMetadata: {},
        }),
      },
    }
    const gw = createWorldbookGateway()
    expect(gw.getCurrentCharLorebookName()).toBe('char_book')
  })

  it('角色无书或无角色时返回 null', async () => {
    stubHost()
    ;(globalThis as unknown as { window: unknown }).window = {
      SillyTavern: {
        getContext: () => ({
          characterId: null,
          characters: [],
          chatMetadata: {},
        }),
      },
    }
    const gw = createWorldbookGateway()
    expect(gw.getCurrentCharLorebookName()).toBeNull()
  })
})
