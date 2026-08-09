import { describe, expect, it } from 'vitest'
import SqliteCore from '../src/db/sqlite/core'
import createFrameRepo from '../src/db/sqlite/storage-frame-repo'
import { createPersistContext } from '../src/db/sqlite/frame-persist'
import executeTableEditSql from '../src/core/table/sql-executor'
import { splitStatements } from '../src/db/sqlite/frame-replay'
import { SQL_EDIT_FORMAT } from '../src/shared/constants/sql-json'
import type { ChatGateway } from '../src/db/gateways/chat'
import type { TableEditSqlV1 } from '../src/shared/types/ai'

function makeChatGateway() {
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
    writeMessageExtra: () => {},
    saveChat: async () => {},
  } as unknown as ChatGateway
}

describe('splitStatements 识别 -- 注释（H2 修复）', () => {
  it('注释前缀行后跟 INSERT，只返回一条语句', () => {
    const parts = splitStatements('-- 表: hero\nINSERT INTO hero VALUES (1)')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatch(/^INSERT/)
  })

  it('两语句之间的注释行不产生独立片段', () => {
    const parts = splitStatements("UPDATE hero SET hp = 80; -- 回复生命\nINSERT INTO hero VALUES (2)")
    expect(parts).toHaveLength(2)
    expect(parts[0]).toMatch(/^UPDATE/)
    expect(parts[1]).toMatch(/^INSERT/)
  })

  it('字符串内的 -- 不被剥离', () => {
    const parts = splitStatements("INSERT INTO hero VALUES ('a--b')")
    expect(parts).toHaveLength(1)
    expect(parts[0]).toContain("'a--b'")
  })

  it('注释行内的分号不切分', () => {
    const parts = splitStatements('-- 注释; 内含分号\nINSERT INTO hero VALUES (1)')
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatch(/^INSERT/)
  })

  it('语句末尾尾注（无换行）不产生空片段', () => {
    const parts = splitStatements("INSERT INTO hero VALUES (1); -- 尾注")
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatch(/^INSERT/)
  })

  it('多条注释与语句混合按序返回', () => {
    const parts = splitStatements("-- 第一段\nINSERT INTO a VALUES (1);\n-- 第二段\nINSERT INTO b VALUES (2)")
    expect(parts).toHaveLength(2)
    expect(parts[0]).toContain('a')
    expect(parts[1]).toContain('b')
  })
})

describe('executeTableEditSql 执行含 -- 注释的 SQL（H2 端到端）', () => {
  it('含注释的整批 SQL 正常执行落库', async () => {
    const core = new SqliteCore()
    await core.init()
    core.run('CREATE TABLE hero (name TEXT, hp INTEGER)')
    core.run("INSERT INTO hero VALUES ('勇者', 50)")
    const gateway = makeChatGateway()
    const repo = createFrameRepo(gateway)
    const ctx = createPersistContext(repo, core)
    const edits: TableEditSqlV1[] = [{
      format: SQL_EDIT_FORMAT,
      sql: "UPDATE hero SET hp = 80; -- 回复生命\nINSERT INTO hero VALUES ('法师', 100)",
    }]
    const result = executeTableEditSql(core, edits, { ctx, messageId: 1 })
    expect(result.ok).toBe(true)
    const rows = core.exec('SELECT name, hp FROM hero')
    expect(rows[0]!.rows).toHaveLength(2)
    const byName = Object.fromEntries(rows[0]!.rows.map((r) => [r.name, r.hp]))
    expect(byName['勇者']).toBe(80)
    expect(byName['法师']).toBe(100)
    core.dispose()
  })
})
