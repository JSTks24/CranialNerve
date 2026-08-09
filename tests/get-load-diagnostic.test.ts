import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import SqliteSyncBridge from '../src/db/sqlite/sync-bridge'
import { createPersistContext, persistFill, writeCheckpoint } from '../src/db/sqlite/frame-persist'
import { buildSnapshotWarnings } from '../src/ui/snapshot-diag'
import type { ChatGateway } from '../src/db/gateways'
import type { CranialNerveSession } from '../src/core/session'
import { CranialNerveSession as RealSession } from '../src/core/session'

interface FakeMessage {
  is_user: boolean
  is_system: boolean
  mes: string
  extra: Record<string, unknown>
}

function makeEnv() {
  const core = new SqliteCore()
  const chat: FakeMessage[] = [
    { is_user: false, is_system: false, mes: '开场白', extra: {} },
    { is_user: true, is_system: false, mes: '玩家回复', extra: {} },
    { is_user: false, is_system: false, mes: 'AI 情节', extra: {} },
  ]
  const gateway = {
    getChat: () => chat,
    readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
    writeMessageExtra: (id: number, key: string, value: unknown) => {
      const m = chat[id]; if (!m) return; if (!m.extra) m.extra = {}; m.extra[key] = value
    },
    saveChat: async () => {},
    readChatMetadata: () => undefined,
    writeChatMetadata: () => {},
  } as unknown as ChatGateway
  ;(globalThis as unknown as { window: unknown }).window = {
    SillyTavern: {
      getContext: () => ({
        chat,
        eventSource: { on() {}, off() {}, makeLast() {} },
        eventTypes: {},
        extensionSettings: {},
        chatMetadata: {},
        characters: {},
        characterId: 0,
        chatId: 'test',
      }),
    },
  }
  return { core, chat, gateway }
}

function makeSessionWithBridge(core: SqliteCore, gateway: ChatGateway): CranialNerveSession {
  const session = new RealSession()
  ;(session as unknown as { syncBridge: SqliteSyncBridge | null }).syncBridge = new SqliteSyncBridge(core, gateway)
  return session
}

function writeFrame(session: CranialNerveSession, core: SqliteCore, messageId: number, sql: string, withCheckpoint: boolean): void {
  const repo = (session as unknown as { syncBridge: SqliteSyncBridge }).syncBridge!.getRepo()
  const ctx = createPersistContext(repo, core)
  persistFill(ctx, messageId, [{ kind: 'sql_batch', statements: [sql], reason: 'ai_fill_table' }], { strategy: 'every-message', retainFloors: 100 })
  if (withCheckpoint) {
    writeCheckpoint(ctx, messageId, 'init')
  }
}

describe('getLoadDiagnostic 实时快照状态（修复陈旧缓存误报）', () => {
  let originalWindow: unknown

  beforeEach(() => {
    originalWindow = (globalThis as unknown as { window?: unknown }).window
  })

  afterEach(() => {
    ;(globalThis as unknown as { window?: unknown }).window = originalWindow
  })

  it('无帧时诊断 snapshotCount=0，buildSnapshotWarnings 不报警', async () => {
    const { core, gateway } = makeEnv()
    await core.init()
    const session = makeSessionWithBridge(core, gateway)
    const diag = session.getLoadDiagnostic()
    expect(diag.snapshotCount).toBe(0)
    expect(diag.snapshotIndex).toBeNull()
    expect(buildSnapshotWarnings(diag)).toEqual([])
    core.dispose()
  })

  it('填表后帧带 checkpoint 时诊断 snapshotIndex 非 null，不误报（删除后恢复场景）', async () => {
    const { core, gateway } = makeEnv()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const session = makeSessionWithBridge(core, gateway)
    writeFrame(session, core, 2, "INSERT INTO t (c) VALUES ('x')", true)
    const diag = session.getLoadDiagnostic()
    expect(diag.snapshotCount).toBeGreaterThan(0)
    expect(diag.snapshotIndex).toBe(2)
    expect(buildSnapshotWarnings(diag)).toEqual([])
    core.dispose()
  })

  it('有帧但无 checkpoint 时诊断 snapshotIndex=null，报警提示快照缺失', async () => {
    const { core, gateway } = makeEnv()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const session = makeSessionWithBridge(core, gateway)
    writeFrame(session, core, 2, "INSERT INTO t (c) VALUES ('x')", false)
    const diag = session.getLoadDiagnostic()
    expect(diag.snapshotCount).toBeGreaterThan(0)
    expect(diag.snapshotIndex).toBeNull()
    expect(buildSnapshotWarnings(diag)).toEqual(['未找到数据库快照，表数据可能已随删除消息丢失'])
    core.dispose()
  })
})
