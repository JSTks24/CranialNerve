import { getHostContext, getRequestHeaders } from './host-context'
import type { WorldInfoData, WorldInfoEntry } from '@shared/types/worldbook'
import { normalizeWiPosition } from '@shared/constants/worldbook'

export interface WorldbookGateway {
  getCurrentCharLorebookName(): string | null
  loadLorebook(name: string): Promise<WorldInfoData>
  deleteWorldbook(name: string): Promise<void>
  saveWorldbook(name: string, entries: Record<string, WorldInfoEntry>): Promise<void>
  listWorldbookNames(): string[]
  refreshWorldInfoList(): Promise<void>
}

export default function createWorldbookGateway(): WorldbookGateway {
  return {
    getCurrentCharLorebookName() {
      const ctx = getHostContext()
      const id = ctx.characterId
      if (id == null) {
        return null
      }
      const world = ctx.characters[Number(id)]?.data?.extensions?.['world']
      return typeof world === 'string' ? world : null
    },
    async loadLorebook(name) {
      const ctx = getHostContext()
      if (typeof ctx.loadWorldInfo !== 'function') {
        throw new Error('loadWorldInfo unavailable')
      }
      const data = await ctx.loadWorldInfo(name)
      if (!data) {
        throw new Error(`lorebook "${name}" not found`)
      }
      const entries: Record<string, WorldInfoEntry> = {}
      for (const [uidStr, entry] of Object.entries(data.entries)) {
        if (entry && typeof entry === 'object') {
          entries[uidStr] = { ...(entry as WorldInfoEntry), position: normalizeWiPosition(entry.position) }
        }
      }
      return { entries }
    },
    async deleteWorldbook(name) {
      const headers = getRequestHeaders()
      headers['Content-Type'] = 'application/json'
      try {
        const res = await fetch('/api/worldinfo/delete', {
          method: 'POST',
          headers,
          body: JSON.stringify({ name }),
        })
        if (!res.ok) {
          throw new Error(`删除世界书失败：${res.status}`)
        }
      } finally {
        await this.refreshWorldInfoList()
      }
    },
    async saveWorldbook(name, entries) {
      const headers = getRequestHeaders()
      headers['Content-Type'] = 'application/json'
      try {
        const res = await fetch('/api/worldinfo/edit', {
          method: 'POST',
          headers,
          body: JSON.stringify({ name, data: { entries } }),
        })
        if (!res.ok) {
          throw new Error(`保存世界书失败：${res.status}`)
        }
      } finally {
        await this.refreshWorldInfoList()
      }
    },
    listWorldbookNames() {
      const ctx = getHostContext()
      if (typeof ctx.getWorldInfoNames !== 'function') {
        return []
      }
      return ctx.getWorldInfoNames()
    },
    async refreshWorldInfoList() {
      const ctx = getHostContext()
      if (typeof ctx.updateWorldInfoList === 'function') {
        await ctx.updateWorldInfoList()
      }
    },
  }
}
