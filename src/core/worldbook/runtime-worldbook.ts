import type { CranialNerveSession } from '../session'
import type { WorldInfoEntry } from '@shared/types/worldbook'
import type { TableDef, TablePlacementPosition } from '@shared/types/table'
import { CHRONICLE_TABLE_NAME, CHRONICLE_COLUMNS } from '@shared/constants/chronicle'
import {
  DEFAULT_ENTRY_PLACEMENT,
  CHRONICLE_ENTRY_PLACEMENT,
  normalizeWiPosition
} from '@shared/constants/worldbook'
import { EVENT_WORLDINFO_ENTRIES_LOADED } from '@shared/constants/events'
import { pushLog } from '@shared/log-buffer'
import { fnv1aHash } from '@shared/fingerprint'
import {
  computeTableFingerprint,
  computeRowFingerprint,
  entryKeywords,
  entryMatches,
  readKeywordsCache,
  writeKeywordsCache
} from '../keyword-cache'
import { computeTimeDelta, resolveStoryNowTime } from '../time'

export const CN_RUNTIME_WORLD = 'CN_RUNTIME'
export const CN_ENTRY_UID_BASE = 1000000
export const CN_ENTRY_COMMENT = 'CN_auto_generated'

export interface TableEntrySource {
  tableName: string
  columns: string[]
  rows: Record<string, unknown>[]
  def: TableDef | null | undefined
}

export interface RuntimeWorldbookController {
  register(session: CranialNerveSession): void
  unregister(): void
  build(session: CranialNerveSession): Promise<WorldInfoEntry[]>
  getEntries(): WorldInfoEntry[]
  getFingerprint(): string | null
  isRegistered(): boolean
}

export function positionToRole(position: TablePlacementPosition): number {
  if (position === 'at_depth_as_user') return 1
  if (position === 'at_depth_as_assistant') return 2
  return 0
}

export function composeTableEntries(
  source: TableEntrySource,
  rowKeysList: string[][] | null,
  startUid: number,
  isChronicle: boolean,
  refTime?: string,
  chatToken?: string
): WorldInfoEntry[] {
  const { tableName, columns, rows } = source
  const entries: WorldInfoEntry[] = []
  let uidCursor = startUid
  if (isChronicle) {
    const placement = CHRONICLE_ENTRY_PLACEMENT
    const chronicleKeyCol = CHRONICLE_COLUMNS.key
    const chronicleSummaryCols = [CHRONICLE_COLUMNS.summary, CHRONICLE_COLUMNS.importantWord]
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!
      const keyCol = findKeyColumn(columns, tableName, row, chronicleKeyCol)
      const summaryCol = findSummaryColumn(columns, tableName, row, chronicleSummaryCols)
      const uid = uidCursor++
      entries.push({
        uid,
        key: [String(keyCol)],
        content: buildChronicleContent(columns, row, refTime, chatToken),
        comment: CN_ENTRY_COMMENT,
        constant: false,
        selective: true,
        position: normalizeWiPosition(placement.position),
        role: positionToRole(placement.position),
        depth: placement.depth,
        order: placement.order + i,
        displayIndex: uid,
        disable: false,
        keysecondary: [summaryCol].filter((s) => s.length > 0)
      })
    }
    return entries
  }
  const placement = source.def?.exportConfig?.entryPlacement ?? DEFAULT_ENTRY_PLACEMENT
  if (rowKeysList === null) {
    const fallbackMarkdown = buildTableMarkdown(tableName, columns, rows)
    if (!fallbackMarkdown) {
      return entries
    }
    const uid = uidCursor++
    entries.push({
      uid,
      key: [tableName],
      content: fallbackMarkdown,
      comment: CN_ENTRY_COMMENT,
      constant: true,
      selective: false,
      position: normalizeWiPosition(placement.position),
      role: positionToRole(placement.position),
      depth: placement.depth,
      order: placement.order,
      displayIndex: uid,
      disable: false
    })
    return entries
  }
  for (let i = 0; i < rows.length; i++) {
    const keys = rowKeysList[i] ?? []
    if (keys.length === 0) {
      continue
    }
    const rowMarkdown = buildRowMarkdown(tableName, columns, rows[i]!)
    if (!rowMarkdown) {
      continue
    }
    const uid = uidCursor++
    entries.push({
      uid,
      key: keys,
      content: rowMarkdown,
      comment: CN_ENTRY_COMMENT,
      constant: false,
      selective: true,
      position: normalizeWiPosition(placement.position),
      role: positionToRole(placement.position),
      depth: placement.depth,
      order: placement.order + i,
      displayIndex: uid,
      disable: false
    })
  }
  return entries
}

export async function computeRowKeysList(
  session: CranialNerveSession,
  tableName: string,
  def: TableDef | null | undefined,
  columns: string[],
  rows: Record<string, unknown>[],
  signal?: AbortSignal
): Promise<string[][] | null> {
  const exportCfg = def?.exportConfig
  if (exportCfg?.keywordMode === 'ai_prompt') {
    const cache = readKeywordsCache(session, tableName)
    const tableFp = computeTableFingerprint(def, columns)
    const validCache = cache !== null && cache.tf === tableFp ? cache : null
    const hasMissing = validCache === null || rows.some((row) => !entryMatches(validCache, def, row))
    if (hasMissing) {
      const tokenAtStart = session.getChatToken()
      try {
        const generated = await session.generateKeywordsForRows(tableName, signal)
        const rowKeysList = generated.some((keys) => keys.length > 0) ? generated : null
        if (rowKeysList !== null && session.getChatToken() === tokenAtStart) {
          writeKeywordsCache(session, tableName, rows, rowKeysList, tableFp)
        }
        return rowKeysList
      } catch (e) {
        pushLog('warn', 'worldbook', `AI 生成行关键词失败 ${tableName}: ${e instanceof Error ? e.message : String(e)}`)
        const fromCache = validCache !== null
          ? rows.map((row) => (entryMatches(validCache, def, row) ? entryKeywords(validCache, row) : []))
          : null
        return fromCache !== null && !fromCache.some((keys) => keys.length > 0) ? null : fromCache
      }
    }
    const rowKeysList = rows.map((row) => entryKeywords(validCache!, row))
    if (!rowKeysList.some((keys) => keys.length > 0)) {
      return null
    }
    return rowKeysList
  }
  const keywordCol = exportCfg?.keywordColumn
  return rows.map((row) => {
    const val = keywordCol ? String(row[keywordCol] ?? '').trim() : ''
    return val ? val.split(/[,，]/).map((k) => k.trim()).filter(Boolean) : []
  })
}

export function computeRuntimeFingerprint(session: CranialNerveSession): string {
  const parts: string[] = []
  for (const tableName of session.listTables()) {
    const def = session.getTableDef(tableName)
    const results = session.getTableRowsWithRowid(tableName)
    const columns = results[0]?.columns ?? []
    const rows = results[0]?.rows ?? []
    const exportCfg = def?.exportConfig
    const isChronicle = tableName === CHRONICLE_TABLE_NAME
    if (!isChronicle && (!exportCfg || !exportCfg.enabled)) {
      continue
    }
    parts.push(`${tableName}|${computeTableFingerprint(def, columns)}`)
    for (const row of rows) {
      parts.push(computeRowFingerprint(row))
    }
  }
  return fnv1aHash(parts.join('|'))
}

export function createRuntimeWorldbookController(): RuntimeWorldbookController {
  let registered = false
  let boundSession: CranialNerveSession | null = null
  let cachedFp: string | null = null
  let cachedEntries: WorldInfoEntry[] = []
  let building: Promise<WorldInfoEntry[]> | null = null

  async function doBuild(target: CranialNerveSession): Promise<WorldInfoEntry[]> {
    const fp = computeRuntimeFingerprint(target)
    if (fp === cachedFp) {
      return cachedEntries
    }
    const entries: WorldInfoEntry[] = []
    let uidCursor = CN_ENTRY_UID_BASE
    for (const tableName of target.listTables()) {
      const results = target.getTableRowsWithRowid(tableName)
      const result = results[0]
      if (!result) {
        continue
      }
      const rows = result.rows
      if (rows.length === 0) {
        continue
      }
      const isChronicle = tableName === CHRONICLE_TABLE_NAME
      if (isChronicle && !target.getConfig().recallEnabled) {
        continue
      }
      const def = target.getTableDef(tableName)
      let rowKeysList: string[][] | null = null
      if (!isChronicle) {
        const exportCfg = def?.exportConfig
        if (exportCfg && !exportCfg.enabled) {
          continue
        }
        if (exportCfg && exportCfg.entryType === 'keyword') {
          rowKeysList = await computeRowKeysList(target, tableName, def, result.columns, rows, target.getTaskAbortSignal())
          if (rowKeysList === null && buildTableMarkdown(tableName, result.columns, rows)) {
            pushLog('warn', 'worldbook', `表 ${tableName} 无可用行关键词，整表降级为常量条目`)
          }
        }
      }
      let chronicleRefTime: string | undefined
      if (isChronicle) {
        chronicleRefTime =
          resolveStoryNowTime(
            rows.map((r) => ({
              key: String(r[CHRONICLE_COLUMNS.key] ?? ''),
              timeStart: r[CHRONICLE_COLUMNS.timeStart] != null ? String(r[CHRONICLE_COLUMNS.timeStart]) : undefined,
              timeEnd: r[CHRONICLE_COLUMNS.timeEnd] != null ? String(r[CHRONICLE_COLUMNS.timeEnd]) : undefined,
              content: {}
            }))
          ) ?? new Date().toISOString()
      }
      const composed = composeTableEntries(
        { tableName, columns: result.columns, rows, def },
        rowKeysList,
        uidCursor,
        isChronicle,
        chronicleRefTime,
        target.getChatToken()
      )
      for (const e of composed) {
        if (e.uid >= uidCursor) {
          uidCursor = e.uid + 1
        }
      }
      entries.push(...composed)
    }
    cachedFp = fp
    cachedEntries = entries
    return entries
  }

  async function build(target: CranialNerveSession): Promise<WorldInfoEntry[]> {
    if (building) {
      return building
    }
    building = doBuild(target).finally(() => {
      building = null
    })
    return building
  }

  async function handler(...args: unknown[]): Promise<void> {
    if (!boundSession) {
      return
    }
    const payload = args[0] as { globalLore?: WorldInfoEntry[] } | undefined
    try {
      if (!boundSession.isChatActive()) {
        return
      }
      const entries = await build(boundSession)
      if (entries.length === 0) {
        return
      }
      const globalLore = payload?.globalLore
      if (!Array.isArray(globalLore)) {
        return
      }
      for (const e of entries) {
        globalLore.push({ ...e, world: CN_RUNTIME_WORLD, vectorized: false })
      }
    } catch (e) {
      pushLog('error', 'worldbook', `运行时世界书注入失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return {
    register(target) {
      if (registered) {
        pushLog('warn', 'worldbook', '运行时世界书注入已注册，忽略重复注册')
        return
      }
      boundSession = target
      registered = true
      target.event.on(EVENT_WORLDINFO_ENTRIES_LOADED, handler)
      pushLog('info', 'worldbook', '运行时世界书注入已注册')
    },
    unregister() {
      if (!registered) {
        return
      }
      if (boundSession) {
        boundSession.event.off(EVENT_WORLDINFO_ENTRIES_LOADED, handler)
      }
      registered = false
      boundSession = null
      cachedFp = null
      cachedEntries = []
      building = null
    },
    build,
    getEntries() {
      return cachedEntries
    },
    getFingerprint() {
      return cachedFp
    },
    isRegistered() {
      return registered
    }
  }
}

let singleton: RuntimeWorldbookController | null = null

export function getRuntimeWorldbookController(): RuntimeWorldbookController {
  if (!singleton) {
    singleton = createRuntimeWorldbookController()
  }
  return singleton
}

export function registerRuntimeWorldbookInjection(session: CranialNerveSession): void {
  getRuntimeWorldbookController().register(session)
}

export function unregisterRuntimeWorldbookInjection(): void {
  getRuntimeWorldbookController().unregister()
}

export async function refreshRuntimeWorldbook(session: CranialNerveSession): Promise<number> {
  const controller = getRuntimeWorldbookController()
  const entries = await controller.build(session)
  const count = entries.length
  pushLog('info', 'worldbook', `运行时世界书已刷新，条目数 ${count}`)
  return count
}

export async function getRuntimeWorldbookEntries(session: CranialNerveSession): Promise<WorldInfoEntry[]> {
  return getRuntimeWorldbookController().build(session)
}

function findKeyColumn(
  columns: string[],
  tableName: string,
  row: Record<string, unknown>,
  chronicleKeyCol?: string
): string {
  const priorityCols =
    tableName === CHRONICLE_TABLE_NAME
      ? [chronicleKeyCol, 'key'].filter((v): v is string => typeof v === 'string' && v.length > 0)
      : ['key', 'id', 'row_id', columns[0] ?? '']
  for (const col of priorityCols) {
    const v = row[col]
    if (v != null && String(v).trim().length > 0) {
      return String(v)
    }
  }
  return String(row.__rowid__ ?? 'unknown')
}

function findSummaryColumn(
  columns: string[],
  tableName: string,
  row: Record<string, unknown>,
  chronicleSummaryCols?: string[]
): string {
  const summaryCols =
    tableName === CHRONICLE_TABLE_NAME
      ? [...(chronicleSummaryCols ?? []), 'chronicle_text', 'important_word']
      : ['summary', 'desc', 'description', 'note', columns[1] ?? '']
  for (const col of summaryCols) {
    const v = row[col]
    if (v != null && String(v).trim().length > 0) {
      const text = String(v)
      return text.length > 80 ? text.slice(0, 80) + '...' : text
    }
  }
  return ''
}

function buildChronicleContent(
  columns: string[],
  row: Record<string, unknown>,
  refTime?: string,
  chatToken?: string
): string {
  const filtered = columns.filter((c) => c !== '__rowid__')
  const obj: Record<string, unknown> = {}
  for (const col of filtered) {
    obj[col] = row[col]
  }
  if (refTime && chatToken) {
    const delta = computeTimeDelta(
      chatToken,
      {
        key: String(row[CHRONICLE_COLUMNS.key] ?? ''),
        timeStart: row[CHRONICLE_COLUMNS.timeStart] != null ? String(row[CHRONICLE_COLUMNS.timeStart]) : undefined,
        timeEnd: row[CHRONICLE_COLUMNS.timeEnd] != null ? String(row[CHRONICLE_COLUMNS.timeEnd]) : undefined,
        content: {}
      },
      refTime
    )
    if (delta !== '时间不明') {
      obj.relative_time = delta
    }
  }
  return JSON.stringify(obj)
}

function buildTableMarkdown(tableName: string, columns: string[], rows: Record<string, unknown>[]): string {
  const filteredCols = columns.filter((c) => c !== '__rowid__')
  if (filteredCols.length === 0) {
    return ''
  }
  let md = `# ${tableName}\n\n`
  md += `| ${filteredCols.join(' | ')} |\n`
  md += `|${filteredCols.map(() => '---').join('|')}|\n`
  for (const row of rows) {
    const cells = filteredCols.map((c) => String(row[c] ?? ''))
    md += `| ${cells.join(' | ')} |\n`
  }
  return md
}

function buildRowMarkdown(tableName: string, columns: string[], row: Record<string, unknown>): string {
  const filteredCols = columns.filter((c) => c !== '__rowid__')
  if (filteredCols.length === 0) {
    return ''
  }
  let md = `# ${tableName}\n\n`
  md += `| ${filteredCols.join(' | ')} |\n`
  md += `|${filteredCols.map(() => '---').join('|')}|\n`
  const cells = filteredCols.map((c) => String(row[c] ?? ''))
  md += `| ${cells.join(' | ')} |\n`
  return md
}
