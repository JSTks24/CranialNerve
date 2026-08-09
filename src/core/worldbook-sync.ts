import type { CranialNerveSession } from './session'
import { CN_WORLD_BOOK_NAME, LEGACY_BOOK_PREFIX, CN_DEBUG_BOOK_NAME } from '@shared/constants/worldbook'
import { pushLog } from '@shared/log-buffer'

export { CN_WORLD_BOOK_NAME, LEGACY_BOOK_PREFIX, CN_DEBUG_BOOK_NAME } from '@shared/constants/worldbook'

export async function cleanupLegacyWorldbooks(session: CranialNerveSession): Promise<void> {
  const wb = session.worldbook
  for (const name of wb.listWorldbookNames()) {
    if (name !== CN_WORLD_BOOK_NAME && !name.startsWith(LEGACY_BOOK_PREFIX)) {
      continue
    }
    try {
      await wb.deleteWorldbook(name)
      pushLog('info', 'worldbook', `已清理旧世界书 ${name}`)
    } catch (e) {
      pushLog('warn', 'worldbook', `清理旧世界书失败: ${name} - ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

export async function cleanupDebugWorldbook(session: CranialNerveSession): Promise<void> {
  const wb = session.worldbook
  if (!wb.listWorldbookNames().includes(CN_DEBUG_BOOK_NAME)) {
    return
  }
  try {
    await wb.deleteWorldbook(CN_DEBUG_BOOK_NAME)
    pushLog('info', 'worldbook', `已清理调试显形世界书 ${CN_DEBUG_BOOK_NAME}`)
  } catch (e) {
    pushLog('warn', 'worldbook', `清理调试显形世界书失败: ${CN_DEBUG_BOOK_NAME} - ${e instanceof Error ? e.message : String(e)}`)
  }
}
