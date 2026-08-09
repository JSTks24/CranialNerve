import { describe, expect, it, vi } from 'vitest'
import { cleanupLegacyWorldbooks } from '../src/core/worldbook-sync'
import { CN_WORLD_BOOK_NAME, LEGACY_BOOK_PREFIX } from '../src/shared/constants/worldbook'

function makeSession(names: string[], overrides: Record<string, unknown> = {}) {
  const worldbook = {
    listWorldbookNames: vi.fn(() => names),
    deleteWorldbook: vi.fn(async () => {}),
    createWorldbook: vi.fn(async () => {}),
    saveLorebook: vi.fn(async () => {}),
    loadLorebook: vi.fn(async () => ({ entries: {} })),
    attachToChat: vi.fn(async () => {}),
    detachFromChat: vi.fn(async () => {}),
    ...overrides
  }
  return {
    worldbook,
    ...overrides
  }
}

describe('cleanupLegacyWorldbooks 清理旧书', () => {
  it('删除固定书与所有旧前缀书，用户书不动', async () => {
    const session = makeSession(['CranialNerve_WorldBook', 'CN_Data_x', 'CN_Data_y', 'user_book'])
    await cleanupLegacyWorldbooks(session as never)
    expect(session.worldbook.deleteWorldbook).toHaveBeenCalledWith(CN_WORLD_BOOK_NAME)
    expect(session.worldbook.deleteWorldbook).toHaveBeenCalledWith(`${LEGACY_BOOK_PREFIX}x`)
    expect(session.worldbook.deleteWorldbook).toHaveBeenCalledWith(`${LEGACY_BOOK_PREFIX}y`)
    expect(session.worldbook.deleteWorldbook).not.toHaveBeenCalledWith('user_book')
  })

  it('无 CN 书时零删除调用', async () => {
    const session = makeSession(['user_book'])
    await cleanupLegacyWorldbooks(session as never)
    expect(session.worldbook.deleteWorldbook).not.toHaveBeenCalled()
  })

  it('删除失败仅 warn 不中断', async () => {
    const session = makeSession(['CranialNerve_WorldBook', 'CN_Data_x'])
    session.worldbook.deleteWorldbook = vi.fn(async () => {
      throw new Error('boom')
    })
    await expect(cleanupLegacyWorldbooks(session as never)).resolves.toBeUndefined()
    expect(session.worldbook.deleteWorldbook).toHaveBeenCalledTimes(2)
  })

  it('不调用 createWorldbook/saveLorebook/attachToChat/detachFromChat（手动迁移逻辑已删）', async () => {
    const session = makeSession(['CranialNerve_WorldBook', 'CN_Data_x'])
    await cleanupLegacyWorldbooks(session as never)
    expect(session.worldbook.createWorldbook).not.toHaveBeenCalled()
    expect(session.worldbook.saveLorebook).not.toHaveBeenCalled()
    expect(session.worldbook.attachToChat).not.toHaveBeenCalled()
    expect(session.worldbook.detachFromChat).not.toHaveBeenCalled()
  })
})
