import { describe, expect, it } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import createFrameRepo from '../src/db/sqlite/storage-frame-repo'
import { createPersistContext } from '../src/db/sqlite/frame-persist'
import executeTableEditSql, { rewriteChronicleInsert, extractChronicleKeySeq } from '../src/core/table/sql-executor'
import { sqlMentionsTable } from '../src/core/table/sql-mentions'
import { SQL_EDIT_FORMAT } from '../src/shared/constants/sql-json'
import type { ChatGateway } from '../src/db/gateways/chat'
import type { TableEditSqlV1 } from '../src/shared/types/ai'

function makeChatGateway(writeMessageExtra: (id: number, key: string, value: unknown) => void) {
  const chat: Array<{ is_user: boolean; mes: string; extra: Record<string, unknown> }> = [
    { is_user: true, mes: 'u', extra: {} },
    { is_user: false, mes: 'a', extra: {} },
  ]
  return {
    getChat: () => chat,
    getLastUserMessageId: () => null,
    appendKeywordsToMessage: () => {},
    readChatMetadata: () => undefined,
    writeChatMetadata: () => {},
    readMessageExtra: (id: number, key: string) => chat[id]?.extra?.[key],
    writeMessageExtra,
    saveChat: async () => {},
  } as unknown as ChatGateway
}

describe('executeTableEditSql 落帧失败处理（1.5 修复：SQL 已执行但落帧失败不再静默丢失）', () => {
  it('落帧失败且补写 checkpoint 也失败时返回 ok:false + infrastructure', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const gateway = makeChatGateway(() => { throw new Error('storage failed') })
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: "INSERT INTO t VALUES ('X')" }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(false)
    expect(result.errorCategory).toBe('infrastructure')
    expect(result.error).toContain('落帧失败')
    core.dispose()
  })

  it('落帧正常时返回 ok:true 且 SQL 已执行', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const gateway = makeChatGateway(() => {})
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: "INSERT INTO t VALUES ('X')" }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(true)
    const rows = core.exec('SELECT * FROM t')
    expect(rows[0]!.rows[0]!.c).toBe('X')
    core.dispose()
  })

  it('无 persist 参数时执行 SQL 并返回 ok:true（手动编辑路径）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: "INSERT INTO t VALUES ('Y')" }]
    const result = executeTableEditSql(core, edits)
    expect(result.ok).toBe(true)
    const rows = core.exec('SELECT * FROM t')
    expect(rows[0]!.rows[0]!.c).toBe('Y')
    core.dispose()
  })

  it('DROP TABLE 被白名单拒绝且表保留（3.4 修复）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (c TEXT)')
    const gateway = makeChatGateway(() => {})
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: 'DROP TABLE t' }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('不允许的语句类型')
    expect(core.listTables()).toContain('t')
    core.dispose()
  })

  it('CREATE/ALTER 被白名单拒绝', async () => {
    const core = new SqliteCore()
    await core.init()
    const gateway = makeChatGateway(() => {})
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: 'CREATE TABLE evil (x TEXT)' }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('不允许的语句类型')
    expect(core.listTables()).not.toContain('evil')
    core.dispose()
  })

  it('INSERT OR REPLACE INTO 被允许执行（含替换语义）', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)')
    core.run("INSERT INTO t VALUES ('1', 'old')")
    const gateway = makeChatGateway(() => {})
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{ format: SQL_EDIT_FORMAT, sql: "INSERT OR REPLACE INTO t VALUES ('1', 'new')" }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(true)
    const rows = core.exec('SELECT * FROM t')
    expect(rows[0]!.rows).toHaveLength(1)
    expect(rows[0]!.rows[0]!.v).toBe('new')
    core.dispose()
  })
})

describe('sqlMentionsTable 识别 INSERT OR REPLACE/IGNORE INTO（H1 修复）', () => {
  it('INSERT OR REPLACE INTO 命中目标表', () => {
    expect(sqlMentionsTable("INSERT OR REPLACE INTO cn_chronicle (key) VALUES ('CN0001')", 'cn_chronicle')).toBe(true)
  })

  it('INSERT OR IGNORE INTO 命中目标表', () => {
    expect(sqlMentionsTable("INSERT OR IGNORE INTO cn_chronicle (key) VALUES ('CN0001')", 'cn_chronicle')).toBe(true)
  })

  it('普通 INSERT INTO / UPDATE / DELETE FROM / REPLACE INTO 仍命中', () => {
    expect(sqlMentionsTable("INSERT INTO cn_chronicle (key) VALUES ('CN0001')", 'cn_chronicle')).toBe(true)
    expect(sqlMentionsTable('UPDATE cn_chronicle SET chronicle_text = 1', 'cn_chronicle')).toBe(true)
    expect(sqlMentionsTable('DELETE FROM cn_chronicle WHERE key = 1', 'cn_chronicle')).toBe(true)
    expect(sqlMentionsTable("REPLACE INTO cn_chronicle (key) VALUES ('CN0001')", 'cn_chronicle')).toBe(true)
  })

  it('同名前缀表不误命中', () => {
    expect(sqlMentionsTable('INSERT INTO cn_chronicle_extra (key) VALUES (1)', 'cn_chronicle')).toBe(false)
    expect(sqlMentionsTable('INSERT INTO cn_chronicle2 (key) VALUES (1)', 'cn_chronicle')).toBe(false)
  })
})

describe('extractChronicleKeySeq 只从 key 列取值（H4 修复）', () => {
  it('key 列位于第一列时取到序号', () => {
    const sql = "INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('CN0005', '剧情')"
    expect(extractChronicleKeySeq(sql)).toBe(5)
  })

  it('数据列含假 CN 编号不误取（key 列在后）', () => {
    const sql = "INSERT INTO cn_chronicle (chronicle_text, important_word, key) VALUES ('物品编号 CN1234 已发放', '剑', 'CN0005')"
    expect(extractChronicleKeySeq(sql)).toBe(5)
  })

  it('key 值不是 CN 格式时返回 null', () => {
    const sql = "INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('foo', '剧情')"
    expect(extractChronicleKeySeq(sql)).toBeNull()
  })

  it('非 cn_chronicle 表的 INSERT 返回 null', () => {
    const sql = "INSERT INTO hero VALUES ('CN1234')"
    expect(extractChronicleKeySeq(sql)).toBeNull()
  })

  it('无 key 列的 INSERT 返回 null', () => {
    const sql = "INSERT INTO cn_chronicle (chronicle_text) VALUES ('剧情')"
    expect(extractChronicleKeySeq(sql)).toBeNull()
  })

  it('多行 VALUES 无法定位 key 返回 null', () => {
    const sql = "INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('CN0005', 'a'), ('CN0006', 'b')"
    expect(extractChronicleKeySeq(sql)).toBeNull()
  })

  it('INSERT OR REPLACE INTO 可提取', () => {
    const sql = "INSERT OR REPLACE INTO cn_chronicle (key, chronicle_text) VALUES ('CN0007', '剧情')"
    expect(extractChronicleKeySeq(sql)).toBe(7)
  })

  it('多语句混合时只取 cn_chronicle 表的 key', () => {
    const sql = "UPDATE hero SET hp = 1; INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('CN0008', '剧情')"
    expect(extractChronicleKeySeq(sql)).toBe(8)
  })
})

describe('rewriteChronicleInsert 楼层 key 改写', () => {
  it('单行 VALUES 改写为 REPLACE 与楼层 key', () => {
    const sql = "INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('CN0099', '剧情')"
    const r = rewriteChronicleInsert(sql, 5)
    expect(r).toContain('REPLACE INTO cn_chronicle')
    expect(r).toContain("'CN0005'")
    expect(r).toContain('剧情')
  })

  it('多行 VALUES 无法安全改写时返回 null（原 SQL 走兜底）', () => {
    const sql = "INSERT INTO cn_chronicle (key, chronicle_text) VALUES ('CN0099', '第一行'), ('CN0100', '第二行')"
    expect(rewriteChronicleInsert(sql, 5)).toBeNull()
  })

  it('缺 key 列的 INSERT 不改写返回 null', () => {
    const sql = "INSERT INTO cn_chronicle (chronicle_text) VALUES ('剧情')"
    expect(rewriteChronicleInsert(sql, 5)).toBeNull()
  })

  it('非 cn_chronicle 语句不改写返回 null', () => {
    const sql = "UPDATE hero SET hp = 50 WHERE name = '勇者'"
    expect(rewriteChronicleInsert(sql, 5)).toBeNull()
  })

  it('INSERT OR REPLACE INTO 与 INSERT OR IGNORE INTO 均改写为楼层 key（H1 修复）', () => {
    const replaceSql = "INSERT OR REPLACE INTO cn_chronicle (key, chronicle_text) VALUES ('CN0099', '剧情')"
    const r1 = rewriteChronicleInsert(replaceSql, 5)
    expect(r1).toContain("'CN0005'")
    const ignoreSql = "INSERT OR IGNORE INTO cn_chronicle (key, chronicle_text) VALUES ('CN0099', '剧情')"
    const r2 = rewriteChronicleInsert(ignoreSql, 5)
    expect(r2).toContain("'CN0005'")
  })
})
