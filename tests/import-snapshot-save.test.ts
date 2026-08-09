import { describe, expect, it, vi } from 'vitest'
import { CranialNerveSession } from '../src/core/session'
import { CHECKPOINT_FORMAT, CHECKPOINT_VERSION, type TableCheckpointFileV1 } from '../src/shared/types/checkpoint-file'

function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

function makeValidFile(): TableCheckpointFileV1 {
  const file: TableCheckpointFileV1 = {
    format: CHECKPOINT_FORMAT,
    version: CHECKPOINT_VERSION,
    createdAt: 0,
    tableSnapshot: { tables: [] },
    templateSnapshot: { templateVersion: 1, tables: [] },
    integrity: { algorithm: 'fnv1a', payloadHash: '' },
  }
  file.integrity.payloadHash = fnv1aHash(JSON.stringify({
    format: file.format,
    version: file.version,
    createdAt: file.createdAt,
    tableSnapshot: file.tableSnapshot,
    templateSnapshot: file.templateSnapshot,
  }))
  return file
}

function makeHost() {
  const syncBridge = {
    applySnapshotExternal: vi.fn(),
    writeCheckpoint: vi.fn(),
  }
  const saveChat = vi.fn(async () => {})
  const host = {
    getSyncBridgeRepo: () => ({}),
    syncBridge,
    chat: { saveChat },
    writeBoundTemplate: vi.fn(),
    template: null,
    currentTemplateId: null,
    nameMapper: null,
    getLastAiMessageId: () => 1,
    toastNotifier: undefined,
  }
  return { host, syncBridge, saveChat }
}

describe('importSnapshot 导入后保存聊天（M4 修复）', () => {
  it('导入成功且保存聊天', async () => {
    const { host, syncBridge, saveChat } = makeHost()
    const r = await CranialNerveSession.prototype.importSnapshot.call(host, makeValidFile())
    expect(r.ok).toBe(true)
    expect(syncBridge.applySnapshotExternal).toHaveBeenCalled()
    expect(syncBridge.writeCheckpoint.mock.calls[0]?.[0]).toBe(1)
    expect(syncBridge.writeCheckpoint.mock.calls[0]?.[1]).toBe('import')
    expect(saveChat).toHaveBeenCalledTimes(1)
  })

  it('校验失败时不保存聊天', async () => {
    const { host, saveChat } = makeHost()
    const r = await CranialNerveSession.prototype.importSnapshot.call(host, { format: 'bad' } as never)
    expect(r.ok).toBe(false)
    expect(saveChat).not.toHaveBeenCalled()
  })

  it('applySnapshotExternal 抛错时不保存聊天且返回错误', async () => {
    const { host, saveChat } = makeHost()
    host.syncBridge.applySnapshotExternal = vi.fn(() => {
      throw new Error('boom')
    })
    const r = await CranialNerveSession.prototype.importSnapshot.call(host, makeValidFile())
    expect(r.ok).toBe(false)
    expect(r.error).toBe('boom')
    expect(saveChat).not.toHaveBeenCalled()
  })

  it('saveChat 失败不影响导入结果（降级仅告警）', async () => {
    const { host, saveChat } = makeHost()
    saveChat.mockRejectedValueOnce(new Error('boom'))
    const r = await CranialNerveSession.prototype.importSnapshot.call(host, makeValidFile())
    expect(r.ok).toBe(true)
  })
})
