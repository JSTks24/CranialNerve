import type { CranialNerveSession } from './session'
import { CN_WORLD_BOOK_NAME, LEGACY_BOOK_PREFIX, CN_DEBUG_BOOK_NAME } from '@shared/constants/worldbook'
import { pushLog } from '@shared/log-buffer'
import { CN_ENTRY_COMMENT } from './worldbook/runtime-worldbook'

export { CN_WORLD_BOOK_NAME, LEGACY_BOOK_PREFIX, CN_DEBUG_BOOK_NAME } from '@shared/constants/worldbook'

async function hasCnFingerprint(session: CranialNerveSession, name: string): Promise<boolean> {
  try {
    const data = await session.worldbook.loadLorebook(name)
    for (const entry of Object.values(data.entries)) {
      if (entry.comment === CN_ENTRY_COMMENT) {
        return true
      }
    }
    return false
  } catch (e) {
    pushLog('warn', 'worldbook', `读取世界书 ${name} 失败，跳过清理: ${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

export async function cleanupLegacyWorldbooks(session: CranialNerveSession): Promise<void> {
  const wb = session.worldbook
  for (const name of wb.listWorldbookNames()) {
    if (name !== CN_WORLD_BOOK_NAME && !name.startsWith(LEGACY_BOOK_PREFIX)) {
      continue
    }
    const hasFp = await hasCnFingerprint(session, name)
    if (!hasFp) {
      pushLog('info', 'worldbook', `旧世界书 ${name} 无 CN 指纹，保留`)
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
  const hasFp = await hasCnFingerprint(session, CN_DEBUG_BOOK_NAME)
  if (!hasFp) {
    pushLog('info', 'worldbook', `调试显形世界书 ${CN_DEBUG_BOOK_NAME} 无 CN 指纹，保留`)
    return
  }
  try {
    await wb.deleteWorldbook(CN_DEBUG_BOOK_NAME)
    pushLog('info', 'worldbook', `已清理调试显形世界书 ${CN_DEBUG_BOOK_NAME}`)
  } catch (e) {
    pushLog('warn', 'worldbook', `清理调试显形世界书失败: ${CN_DEBUG_BOOK_NAME} - ${e instanceof Error ? e.message : String(e)}`)
  }
}
