import { describe, expect, it } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import createFrameRepo, { BROKEN_FRAME_KEY_PREFIX } from '../src/db/sqlite/storage-frame-repo'
import { createPersistContext, appendSqlLog, writeCheckpoint } from '../src/db/sqlite/frame-persist'
import { FRAME_FIELD_PREFIX } from '../src/shared/constants/msg-fields'
import type { ChatGateway } from '../src/db/gateways/chat'
import type { StorageFrame } from '../src/shared/types/storage-frame'

function makeRepo() {
  const chat: { extra: Record<string, unknown> }[] = [{ extra: {} }, { extra: {} }]
  const gateway = {
    getChat: () => chat,
    readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
    writeMessageExtra: (id: number, key: string, value: unknown) => {
      const msg = chat[id]
      if (!msg) return
      msg.extra[key] = value
    },
    saveChat: async () => {},
  } as unknown as ChatGateway
  return createFrameRepo(gateway)
}

describe('R1 损坏帧写入守卫（隔离备份而非静默覆盖）', () => {
  function makeRepoWithBrokenFrame() {
    const chat: { extra: Record<string, unknown> }[] = [
      { extra: {} },
      { extra: { [FRAME_FIELD_PREFIX]: '{broken json' } },
    ]
    const gateway = {
      getChat: () => chat,
      readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
      writeMessageExtra: (id: number, key: string, value: unknown) => {
        const msg = chat[id]
        if (!msg) return
        msg.extra[key] = value
      },
      saveChat: async () => {},
    } as unknown as ChatGateway
    return { repo: createFrameRepo(gateway), chat }
  }

  it('appendSqlLog 遇损坏帧 → 原串搬移到 CN_FRAME_BROKEN_N、槽位写新 v2 帧', async () => {
    const core = new SqliteCore()
    await core.init()
    const { repo, chat } = makeRepoWithBrokenFrame()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [{ kind: 'sql_batch', statements: ['INSERT INTO t VALUES (1)'] }])
    expect(chat[1]!.extra[BROKEN_FRAME_KEY_PREFIX + 1]).toBe('{broken json')
    expect(chat[1]!.extra[FRAME_FIELD_PREFIX]).toBeDefined()
    const frame = repo.loadFrame(1)
    expect(frame?.version).toBe(2)
    expect(frame?.logEntries).toHaveLength(1)
    core.dispose()
  })

  it('writeCheckpoint 遇损坏帧 → 隔离备份后写新 checkpoint', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    core.run("INSERT INTO t VALUES ('seed')")
    const { repo, chat } = makeRepoWithBrokenFrame()
    const ctx = createPersistContext(repo, core)
    writeCheckpoint(ctx, 1, 'manual')
    expect(chat[1]!.extra[BROKEN_FRAME_KEY_PREFIX + 1]).toBe('{broken json')
    const frame = repo.loadFrame(1)
    expect(frame?.checkpoint?.reason).toBe('manual')
    expect(frame?.checkpoint?.data.tables[0]?.rows).toHaveLength(1)
    core.dispose()
  })

  it('帧缺失时无隔离行为（正常建新帧）', async () => {
    const core = new SqliteCore()
    await core.init()
    const chat: { extra: Record<string, unknown> }[] = [{ extra: {} }, { extra: {} }]
    const gateway = {
      getChat: () => chat,
      readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
      writeMessageExtra: (id: number, key: string, value: unknown) => {
        const msg = chat[id]
        if (!msg) return
        msg.extra[key] = value
      },
      saveChat: async () => {},
    } as unknown as ChatGateway
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [{ kind: 'sql_batch', statements: ['INSERT INTO t VALUES (1)'] }])
    expect(chat[1]!.extra[BROKEN_FRAME_KEY_PREFIX + 1]).toBeUndefined()
    expect(repo.loadFrame(1)?.logEntries).toHaveLength(1)
    core.dispose()
  })
})

describe('frame-persist summarizedReasons（手动 checkpoint 后 ai_fill 元信息不丢）', () => {
  it('appendSqlLog 把 ai_fill reason 累积进 summarizedReasons', async () => {
    const core = new SqliteCore()
    await core.init()
    const repo = makeRepo()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ['INSERT INTO t VALUES (1)'], reason: 'ai_fill_table' },
      { kind: 'sql_batch', statements: ['INSERT INTO cn_chronicle VALUES (1)'], reason: 'ai_fill_chronicle' },
    ])
    const frame = repo.loadFrame(1)
    expect(frame?.summarizedReasons).toEqual(['ai_fill_table', 'ai_fill_chronicle'])
    core.dispose()
  })

  it('manual_edit 等非 ai_fill reason 不累积', async () => {
    const core = new SqliteCore()
    await core.init()
    const repo = makeRepo()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ['UPDATE t SET c = 1'], reason: 'manual_edit' },
    ])
    const frame = repo.loadFrame(1)
    expect(frame?.summarizedReasons).toBeUndefined()
    core.dispose()
  })

  it('writeCheckpoint 清空 logEntries 但保留 summarizedReasons', async () => {
    const core = new SqliteCore()
    await core.init()
    const repo = makeRepo()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ['INSERT INTO t VALUES (1)'], reason: 'ai_fill_table' },
    ])
    writeCheckpoint(ctx, 1, 'manual')
    const frame = repo.loadFrame(1)
    expect(frame?.logEntries).toHaveLength(0)
    expect(frame?.summarizedReasons).toEqual(['ai_fill_table'])
    core.dispose()
  })

  it('writeCheckpoint 后新的 ai_fill reason 继续合并', async () => {
    const core = new SqliteCore()
    await core.init()
    const repo = makeRepo()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ['INSERT INTO t VALUES (1)'], reason: 'ai_fill_table' },
    ])
    writeCheckpoint(ctx, 1, 'manual')
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ['INSERT INTO cn_chronicle VALUES (1)'], reason: 'ai_fill_chronicle' },
    ])
    const frame = repo.loadFrame(1)
    expect(frame?.summarizedReasons).toEqual(['ai_fill_table', 'ai_fill_chronicle'])
    core.dispose()
  })

  it('writeCheckpoint 快照是拍摄时刻的数据库状态（含已有数据）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    core.run("INSERT INTO t VALUES ('old')")
    const repo = makeRepo()
    const ctx = createPersistContext(repo, core)
    appendSqlLog(ctx, 1, [
      { kind: 'sql_batch', statements: ["INSERT INTO t VALUES ('x')"], reason: 'ai_fill_table' },
    ])
    writeCheckpoint(ctx, 1, 'manual')
    const frame = repo.loadFrame(1) as StorageFrame
    expect(frame.checkpoint!.data.tables[0]!.rows).toEqual([{ c: 'old' }])
    core.dispose()
  })
})
