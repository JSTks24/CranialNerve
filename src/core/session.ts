import SqliteCore from '@db/sqlite/core'
import { loadDefaultPrompts } from '@db/gateways/prompt'
import {
  loadDefaultTemplate,
  getDefaultTemplate as getGatewayDefaultTemplate,
  getDefaultChronicleTable as getGatewayDefaultChronicleTable
} from '@db/gateways/template'
import {
  createAiGateway,
  createCharacterGateway,
  createChatGateway,
  createConfigGateway,
  createEventGateway,
  createFileStorageGateway,
  createVectorGateway,
  createWorldbookGateway,
  getHostContext
} from '@db/gateways'
import type {
  AiGateway,
  AiChatMessage,
  ChatGateway,
  CharacterGateway,
  EventGateway,
  VectorGateway,
  WorldbookGateway
} from '@db/gateways'
import type { ConfigGateway } from '@db/gateways/config'
import SqliteSyncBridge from '@db/sqlite/sync-bridge'
import { persistFill, createPersistContext, writeBucketCheckpoint, retainRecentFrames } from '@db/sqlite/frame-persist'
import type { MutationOperation } from '@shared/types/storage-frame'
import NameMapper from '@shared/namemapper'
import { buildCreateTableSql, quoteIdent } from '@shared/template-builder'
import { CHRONICLE_TABLE_NAME, CHRONICLE_COLUMNS } from '@shared/constants/chronicle'
import { validateTimeRegistration, clearTimeRegistration } from './time'
import { clearChatData } from './chat-reset'
import { flushChatSave } from './chat-save'
import { migrateChronicleKeymap } from './table/chronicle-keymap'
import { EVENT_CHAT_CHANGED } from '@shared/constants/events'
import type { CardTemplate } from '@shared/types/card'
import type { QueryResult, TableDef } from '@shared/types/table'
import type {
  CranialNerveConfig,
  AiPreset,
  ScenePreset,
  PromptSegment,
  PromptSceneKey,
  ProgressStarter,
  ToastNotifier,
  TableTemplatePreset
} from '@shared/types/config'
import { TableEditor } from './table'
import type { ChronicleEntry } from '@shared/types/worldbook'
import createChronicleRecaller, { type ChronicleRecaller } from './chronicle'
import createVectorIndexStore, { type VectorIndexStore } from './chronicle/vector-index-store'
import createWriteQueue, { type WriteQueue } from './write-queue'
import { cleanupLegacyWorldbooks, cleanupDebugWorldbook } from './worldbook-sync'
import { registerRuntimeWorldbookInjection, refreshRuntimeWorldbook } from './worldbook/runtime-worldbook'
import { resetFillScheduler, onGenerationEnded, onMessageSentForFill, isFillInProgress, markGenerationStopped, resetGenerationStopped, buildWorldbookContext, snapshotLastAiLength, rollbackFillProgress, runManualFill, runManualCatchUp, type ExecuteFillOptions, type ManualCatchUpOptions } from './table/fill-orchestrator'
import { onPromptReady } from './chronicle/recall-orchestrator'
import { getStreamingProcessor } from '@db/gateways/host-context'
import { getPersonaDescription, getCharDescription, getUserName } from '@db/gateways/host-state'
import { stripKeyLineFromMes } from '@shared/recall-payload'
import { RECALL_FIELD_PREFIX } from '@shared/constants'
import { exportCheckpoint, validateCheckpointFile } from './checkpoint-transfer'
import { pushLog } from '@shared/log-buffer'
import { notifyDataChanged } from './data-version'
import { EVENT_GENERATION_ENDED, EVENT_GENERATION_AFTER_COMMANDS, EVENT_CHAT_RENAMED, EVENT_GENERATION_STARTED, EVENT_GENERATION_STOPPED, EVENT_MESSAGE_DELETED, EVENT_MESSAGE_SENT, EVENT_MESSAGE_EDITED, EVENT_GENERATE_AFTER_COMBINE_PROMPTS } from '@shared/constants/events'

function parseRowKeywords(raw: string, expectedRows: number): string[][] {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced?.[1] ?? trimmed).trim()
  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start === -1 || end === -1 || end <= start) {
    return Array.from({ length: expectedRows }, () => [])
  }
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    if (!Array.isArray(parsed)) {
      return Array.from({ length: expectedRows }, () => [])
    }
    return parsed.map((item) => {
      if (!Array.isArray(item)) return []
      return item
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim())
    })
  } catch {
    return Array.from({ length: expectedRows }, () => [])
  }
}

function stripChatFileSuffix(name: string): string {
  return name.replace(/\.jsonl$/i, '')
}

export class CranialNerveSession {
  readonly core: SqliteCore
  readonly character: CharacterGateway
  readonly chat: ChatGateway
  readonly ai: AiGateway
  readonly config: ConfigGateway
  readonly event: EventGateway
  readonly worldbook: WorldbookGateway
  readonly vector: VectorGateway
  readonly vectorIndexStore: VectorIndexStore
  private syncBridge: SqliteSyncBridge | null = null
  private tableEditor: TableEditor | null = null
  private nameMapper: NameMapper | null = null
  private template: CardTemplate | null = null
  private currentTemplateId: string | null = null
  private chronicleRecaller: ChronicleRecaller | null = null
  private writeQueue: WriteQueue
  private progressNotifier?: ProgressStarter
  private toastNotifier?: ToastNotifier
  private recallCardRenderer?: (msgId: number) => void
  private currentChatToken: string | null = null
  private autoSwitchHandler: ((...args: unknown[]) => unknown) | null = null
  private reloadSeq = 0
  private initFailed = false
  private lastRecalledUserSendDate: string | null = null
  private realGenerationPending = false
  private regenerateFillPending = false
  private fillFailedBeforeGeneration = false
  private regenerateState: { lastAiId: number; lastAiMes: string } | null = null
  private taskAbortCtrl: AbortController = new AbortController()
  private configWriteWarned = false
  private dbLoadOk = false
  private persistBlockedWarned = false

  constructor() {
    this.core = new SqliteCore()
    this.character = createCharacterGateway()
    this.chat = createChatGateway()
    this.ai = createAiGateway()
    this.config = createConfigGateway()
    this.event = createEventGateway()
    this.worldbook = createWorldbookGateway()
    this.vector = createVectorGateway()
    this.vectorIndexStore = createVectorIndexStore(createFileStorageGateway())
    this.writeQueue = createWriteQueue()
  }

  async init(): Promise<void> {
    try {
      await loadDefaultPrompts()
      await loadDefaultTemplate()
      await this.core.init()
      this.syncBridge = new SqliteSyncBridge(this.core, this.chat)
      this.tableEditor = new TableEditor(this.core, this.ai)
      this.startAutoSwitch()
      this.bindCoreEvents()
      registerRuntimeWorldbookInjection(this)
      await cleanupDebugWorldbook(this)
      await this.reloadForChatChange()
      this.initFailed = false
    } catch (e) {
      this.initFailed = true
      pushLog('error', 'session', `初始化失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  isInitialized(): boolean {
    return !this.initFailed && this.syncBridge !== null && this.tableEditor !== null
  }

  private eventsBound = false
  private bindCoreEvents(): void {
    if (this.eventsBound) return
    this.eventsBound = true
    this.event.makeLast(EVENT_GENERATION_ENDED, async () => {
      pushLog('info', 'session', `GENERATION_ENDED 触发，regenerateFillPending=${this.regenerateFillPending} realGenerationPending=${this.realGenerationPending}`)
      if (this.regenerateFillPending) {
        this.regenerateFillPending = false
        this.realGenerationPending = false
        if (this.regenerateState) {
          const lastAiId = this.regenerateState.lastAiId
          const lastAiMes = this.regenerateState.lastAiMes
          this.regenerateState = null
          if (this.regenerateHasNoOutput(lastAiId, lastAiMes)) {
            pushLog('warn', 'session', 'regenerate/swipe 失败或未产出，保留该楼数据，跳过自动重填')
            return
          }
          try {
            if (lastAiId != null && this.syncBridge) {
              this.syncBridge.getRepo().removeFramesFrom(lastAiId)
              rollbackFillProgress(this, lastAiId)
            }
            await this.reloadForChatChange()
          } catch (e) {
            pushLog('error', 'session', `regenerate 回退失败: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
        const cfg = this.getConfig()
        const tableFreq = Math.max(0, cfg.tableFill.updateFrequency ?? 1)
        const chronicleFreq = Math.max(0, cfg.chronicleFill.updateFrequency ?? 1)
        const tableRegen = cfg.tableFill.autoFillTrigger === 'after-ai' && cfg.tableFill.regenerateFill && tableFreq > 0
        const chronicleRegen = cfg.chronicleFill.autoFillTrigger === 'after-ai' && cfg.chronicleFill.regenerateFill && chronicleFreq > 0
        if (tableRegen || chronicleRegen) {
          onGenerationEnded(this, { force: true }).catch((e) => {
            pushLog('error', 'session', `onGenerationEnded(force) error: ${e instanceof Error ? e.message : String(e)}`)
          })
        } else {
          pushLog('warn', 'session', 'regenerate 已回退该楼数据；未开启 regenerateFill 自动重填，可通过手动追平或下次发送补填')
        }
        return
      }
      if (!this.realGenerationPending) {
        return
      }
      this.realGenerationPending = false
      onGenerationEnded(this).catch((e) => {
        pushLog('error', 'session', `onGenerationEnded error: ${e instanceof Error ? e.message : String(e)}`)
      })
    })
    this.event.makeLast(EVENT_GENERATION_AFTER_COMMANDS, (...args: unknown[]) => {
      const type = args[0] as string | undefined
      const dryRun = args[2] as boolean | undefined
      if (dryRun) {
        return
      }
      this.realGenerationPending = true
      notifyDataChanged()
      const isRegenerate = type === 'regenerate' || type === 'swipe'
      if (isRegenerate) {
        this.fillFailedBeforeGeneration = false
        pushLog('info', 'session', 'regenerate/swipe：延迟删除旧帧，生成成功后回退并填表，中止则保留数据')
        const lastAiId = this.getLastAiMessageId()
        if (lastAiId != null) {
          const lastAiMes = this.chat.getChat()[lastAiId]?.mes ?? ''
          this.regenerateState = { lastAiId, lastAiMes }
          this.regenerateFillPending = true
        }
        return undefined
      }
      return undefined
    })
    this.event.makeLast(EVENT_MESSAGE_SENT, async (...args: unknown[]) => {
      const msgId = args[0]
      if (typeof msgId !== 'number') {
        return
      }
      if (isFillInProgress()) {
        pushLog('warn', 'session', '填表/纪要生成中，跳过本轮召回')
        return
      }
      const chat = this.chat.getChat()
      const msg = chat[msgId]
      if (!msg || !msg.is_user) {
        return
      }
      const sendDate = msg.send_date
      pushLog('info', 'session', `MESSAGE_SENT msgId=${msgId} sendDate=${sendDate} lastRecalled=${this.lastRecalledUserSendDate}`)
      if (sendDate && sendDate === this.lastRecalledUserSendDate) {
        pushLog('info', 'session', '玩家消息未变，跳过召回')
        return
      }
      this.lastRecalledUserSendDate = sendDate ?? null
      try {
        const fillResult = await onMessageSentForFill(this, msgId)
        if (fillResult && !fillResult.ok) {
          const category = fillResult.errorCategory
          const isAbort = fillResult.error === 'aborted'
          if (!isAbort && category !== 'config' && category !== 'conflict') {
            this.fillFailedBeforeGeneration = true
            const failText = fillResult.error ?? '数据更新失败'
            const notifier = this.progressNotifier
            const progress = notifier?.(`CranialNerve ${failText}，本次发送已中止，请重新发送`)
            progress?.fail(failText)
            return
          }
        }
      } catch (e) {
        this.fillFailedBeforeGeneration = true
        const failText = e instanceof Error ? e.message : String(e)
        const notifier = this.progressNotifier
        const progress = notifier?.('CranialNerve 数据更新失败，本次发送已中止，请重新发送')
        progress?.fail(failText)
        pushLog('error', 'session', `onMessageSentForFill error: ${failText}`)
        return
      }
      return onPromptReady(this, msgId).then((recalled) => {
        if (!recalled) {
          this.lastRecalledUserSendDate = null
          this.realGenerationPending = false
        }
      }).catch((e) => {
        pushLog('error', 'session', `onPromptReady error: ${e instanceof Error ? e.message : String(e)}`)
      })
    })
    this.event.on(EVENT_GENERATION_STARTED, () => {
      resetGenerationStopped()
      snapshotLastAiLength(this)
    })
    this.event.makeLast(EVENT_GENERATE_AFTER_COMBINE_PROMPTS, (...args: unknown[]) => {
      if (!this.fillFailedBeforeGeneration) {
        return
      }
      this.fillFailedBeforeGeneration = false
      const payload = args[0] as { dryRun?: boolean } | undefined
      if (payload?.dryRun === true) {
        return
      }
      pushLog('warn', 'session', '填表失败，中止本次 AI 生成')
      try {
        getHostContext().stopGeneration?.()
      } catch (e) {
        pushLog('error', 'session', `stopGeneration 调用失败: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    this.event.on(EVENT_GENERATION_STOPPED, () => {
      markGenerationStopped()
      this.regenerateState = null
    })
    this.event.on(EVENT_MESSAGE_EDITED, (...args: unknown[]) => {
      const msgId = args[0]
      if (typeof msgId !== 'number') {
        return
      }
      const msg = this.chat.getChat()[msgId]
      if (!msg || !msg.is_user) {
        return
      }
      const extra = msg.extra as Record<string, unknown> | undefined
      if (!extra || !(RECALL_FIELD_PREFIX in extra)) {
        return
      }
      const expected = stripKeyLineFromMes(String(msg.mes ?? ''))
      if (extra.display_text !== expected) {
        extra.display_text = expected
        try {
          getHostContext().updateMessageBlock?.(msgId, msg)
        } catch {}
      }
    })
    this.event.on(EVENT_CHAT_RENAMED, (...args: unknown[]) => {
      const payload = args[0] as { oldFileName?: string; newFileName?: string } | undefined
      if (payload?.oldFileName && payload?.newFileName) {
        const oldToken = stripChatFileSuffix(payload.oldFileName)
        const newToken = stripChatFileSuffix(payload.newFileName)
        this.vectorIndexStore.migrate(oldToken, newToken).catch((e) => {
          pushLog('error', 'session', `向量索引迁移失败: ${e instanceof Error ? e.message : String(e)}`)
        })
      }
    })
    this.event.on(EVENT_MESSAGE_DELETED, (...args: unknown[]) => {
      pushLog('info', 'session', '消息删除，重建内存库以回退数据')
      if (this.syncBridge) {
        const newLength = typeof args[0] === 'number' ? args[0] : this.chat.getChat().length
        if (newLength <= 0) {
          this.syncBridge.getRepo().removeAllFrames()
        }
      }
      this.reloadForChatChange().catch((e) => {
        pushLog('error', 'session', `删除消息后重建失败: ${e instanceof Error ? e.message : String(e)}`)
      })
    })
  }

  private setupChronicle(): void {
    const tableReader = async (): Promise<ChronicleEntry[]> => this.getChronicleEntries()
    this.chronicleRecaller = createChronicleRecaller(this.ai, tableReader, this.vector, this.vectorIndexStore)
  }

  getChronicleEntries(): ChronicleEntry[] {
    const kKey = CHRONICLE_COLUMNS.key
    const kTimeStart = CHRONICLE_COLUMNS.timeStart
    const kTimeEnd = CHRONICLE_COLUMNS.timeEnd
    const kLocation = CHRONICLE_COLUMNS.location
    const kSummary = CHRONICLE_COLUMNS.summary
    const kImportantWord = CHRONICLE_COLUMNS.importantWord
    let result: QueryResult[]
    try {
      result = this.core.exec(`SELECT * FROM "${CHRONICLE_TABLE_NAME.replace(/"/g, '""')}"`)
    } catch (e) {
      pushLog('warn', 'session', `纪要表读取失败: ${e instanceof Error ? e.message : String(e)}`)
      return []
    }
    const first = result[0]
    if (!first) return []
    const pick = (r: Record<string, unknown>, name?: string): string =>
      name ? String(r[name] ?? '') : ''
    return first.rows.map((r) => ({
      key: pick(r, kKey),
      timeStart: pick(r, kTimeStart),
      timeEnd: pick(r, kTimeEnd),
      content: {
        summary: pick(r, kSummary),
        storyTime: pick(r, kTimeStart),
        importantWord: pick(r, kImportantWord),
        location: pick(r, kLocation)
      }
    }))
  }

  renderRecallCard(msgId: number): void {
    pushLog('info', 'session', `renderRecallCard msgId=${msgId} renderer=${!!this.recallCardRenderer}`)
    if (!this.recallCardRenderer) return
    try {
      this.recallCardRenderer(msgId)
    } catch (e) {
      pushLog('warn', 'session', `召回卡片渲染失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  async getWorldbookPreview(scanText: string): Promise<string> {
    try {
      return await buildWorldbookContext(this, scanText)
    } catch (e) {
      pushLog('warn', 'session', `世界书预览失败: ${e instanceof Error ? e.message : String(e)}`)
      return ''
    }
  }

  getConversationText(depth = 10): string {
    const chat = this.chat.getChat()
    const userName = getUserName()
    const recent = chat.slice(-depth)
    return recent.map((m) => `${m.is_user ? userName : 'Assistant'}: ${m.mes}`).join('\n')
  }

  getPersonaDescription(): string {
    return getPersonaDescription()
  }

  getCharDescription(): string {
    return getCharDescription()
  }

  getLastUserMessage(): string {
    const chat = this.chat.getChat()
    const idx = this.getLastUserIdx()
    if (idx < 0) return ''
    return chat[idx]?.mes ?? ''
  }

  async generateKeywordsForRows(tableName: string, signal?: AbortSignal): Promise<string[][]> {
    const cfg = this.getConfig()
    const preset = this.getAiPresetForScene(cfg.tableFillPresetId)
    if (!preset) {
      throw new Error('未配置 AI 预设，请先在 API 配置中设置')
    }
    const tableData = this.getTableData(tableName)
    const rows = tableData[0]?.rows ?? []
    if (rows.length === 0) {
      return []
    }
    const def = this.getTableDef(tableName)
    const aiSegments = def?.exportConfig?.keywordAiPrompt ?? []
    if (aiSegments.length === 0) {
      return []
    }
    const messages: AiChatMessage[] = [
      ...aiSegments.map((s) => ({ role: s.role, content: s.content })),
      {
        role: 'user',
        content: `表 ${tableName} 当前数据（${rows.length} 行）：\n${JSON.stringify(rows)}\n\n请为每一行生成用于触发世界书注入的独特关键词。只输出 JSON 数组，每个元素是该行关键词数组，行数与输入行数一致，如：[["行1关键词1","行1关键词2"],["行2关键词1"]]`
      }
    ]
    const raw = await this.ai.chatCompletion(
      messages,
      { baseURL: preset.baseURL, apiKey: preset.apiKey, customIncludeBody: preset.customIncludeBody, customExcludeBody: preset.customExcludeBody, customIncludeHeaders: preset.customIncludeHeaders, responseFormat: preset.responseFormat },
      { model: preset.model, max_tokens: preset.maxTokens, temperature: preset.temperature, top_p: preset.topP, frequency_penalty: preset.frequencyPenalty, presence_penalty: preset.presencePenalty, seed: preset.seed ?? undefined, stream: preset.stream },
      signal,
      { timeoutMs: cfg.pending.aiCallTimeoutMs, timeoutRetries: cfg.pending.aiTimeoutRetries, scene: 'keyword-gen' }
    )
    return parseRowKeywords(raw, rows.length)
  }

  startAutoSwitch(): void {
    if (this.autoSwitchHandler) {
      return
    }
    const handler = async () => {
      this.regenerateFillPending = false
      try {
        await this.reloadForChatChange()
      } catch (e) {
        pushLog('error', 'session', `reloadForChatChange 失败: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    this.autoSwitchHandler = handler
    this.event.on(EVENT_CHAT_CHANGED, handler)
  }

  stopAutoSwitch(): void {
    if (this.autoSwitchHandler) {
      this.event.off(EVENT_CHAT_CHANGED, this.autoSwitchHandler)
      this.autoSwitchHandler = null
    }
  }

  getTaskAbortSignal(): AbortSignal | undefined {
    return this.taskAbortCtrl.signal
  }

  private abortCurrentTask(): void {
    this.taskAbortCtrl.abort()
    this.taskAbortCtrl = new AbortController()
  }

  async reloadForChatChange(): Promise<void> {
    const mySeq = ++this.reloadSeq
    const prevToken = this.currentChatToken
    try {
      const ctx = getHostContext()
      const chatId = ctx.chatId ?? ctx.getCurrentChatId?.()
      if (chatId && typeof chatId === 'string') {
        this.currentChatToken = chatId
      }
    } catch {}
    this.lastRecalledUserSendDate = null
    this.realGenerationPending = false
    this.fillFailedBeforeGeneration = false
    this.abortCurrentTask()
    await flushChatSave(this)
    try {
      await this.writeQueue.waitForDrain(this.getConfig().pending.writeQueueDrainTimeoutMs)
    } catch (e) {
      pushLog('warn', 'session', `等待写入队列超时，强制继续重建（已中断进行中的 AI 任务）: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (mySeq !== this.reloadSeq) {
      return
    }
    if (prevToken) {
      clearTimeRegistration(prevToken)
    }
    this.core.dispose()
    try {
      await this.core.init()
    } catch (e) {
      pushLog('error', 'session', `core.init 失败: ${e instanceof Error ? e.message : String(e)}`)
      return
    }
    if (mySeq !== this.reloadSeq) {
      return
    }
    this.nameMapper = null
    this.template = null
    resetFillScheduler()
    this.setupChronicle()
    try {
      this.initSessionTemplate()
    } catch (e) {
      pushLog('warn', 'session', `模板加载异常: ${e instanceof Error ? e.message : String(e)}`)
      if (this.hasValidChatToken()) {
        this.toastNotifier?.warning('模板加载异常，已降级使用默认表结构')
      }
    }
    if (mySeq !== this.reloadSeq) {
      return
    }
    this.core.run(buildCreateTableSql(this.getChronicleTableDef()))
    this.loadFromChat()
    migrateChronicleKeymap(this)
    this.warnOnCriticalLoadWarnings()
    if (mySeq !== this.reloadSeq) {
      return
    }
    this.backfillRecallDisplayText()
    await this.setupWorldbook(mySeq)
    notifyDataChanged()
  }

  private backfillRecallDisplayText(): void {
    const chat = this.chat.getChat()
    for (let i = 0; i < chat.length; i++) {
      const msg = chat[i]
      if (!msg || !msg.is_user) {
        continue
      }
      const extra = msg.extra as Record<string, unknown> | undefined
      if (!extra || !(RECALL_FIELD_PREFIX in extra)) {
        continue
      }
      const expected = stripKeyLineFromMes(String(msg.mes ?? ''))
      if (extra.display_text !== expected) {
        extra.display_text = expected
      }
    }
  }

  getChatToken(): string {
    if (this.currentChatToken) {
      return this.currentChatToken
    }
    try {
      const ctx = getHostContext()
      const chatId = ctx.chatId ?? ctx.getCurrentChatId?.()
      if (chatId && typeof chatId === 'string') {
        this.currentChatToken = chatId
        return chatId
      }
    } catch {}
    this.currentChatToken = `cn_${Date.now().toString(36)}`
    return this.currentChatToken
  }

  isChatActive(): boolean {
    try {
      const ctx = getHostContext()
      const chatId = ctx.chatId ?? ctx.getCurrentChatId?.()
      return !!(chatId && typeof chatId === 'string')
    } catch {
      return false
    }
  }

  hasValidChatToken(): boolean {
    try {
      const ctx = getHostContext()
      const chatId = ctx.chatId ?? ctx.getCurrentChatId?.()
      return !!chatId && typeof chatId === 'string'
    } catch {
      return false
    }
  }

  private async setupWorldbook(mySeq: number): Promise<void> {
    if (mySeq !== this.reloadSeq) {
      return
    }
    try {
      await cleanupLegacyWorldbooks(this)
    } catch (e) {
      pushLog('error', 'session', `世界书初始化失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  initGameSession(template: CardTemplate, id?: string): void {
    validateTimeRegistration(this.getChatToken())
    this.template = template
    this.currentTemplateId = id ?? null
    this.nameMapper = new NameMapper(template.tables)
    for (const table of template.tables) {
      if (!table.name || table.columns.length === 0 || table.enabled === false) continue
      this.core.run(buildCreateTableSql(table))
    }
    this.core.run(buildCreateTableSql(this.getChronicleTableDef()))
  }

  initGameSessionFromCard(): CardTemplate | null {
    const template = this.character.readTemplateFromCard()
    if (template) {
      this.initGameSession(template, '__card__')
    }
    return template
  }

  async reinitWithTemplate(template: CardTemplate, id?: string): Promise<void> {
    await this.runWrite(async () => {
      const hasChronicle = this.core.listTables().includes(CHRONICLE_TABLE_NAME)
      const oldRows = hasChronicle ? (this.getTableRowsWithRowid(CHRONICLE_TABLE_NAME)[0]?.rows ?? []) : []
      this.template = template
      this.currentTemplateId = id ?? null
      this.nameMapper = new NameMapper(template.tables)
      this.core.dispose()
      await this.core.init()
      for (const table of template.tables) {
        if (!table.name || table.columns.length === 0 || table.enabled === false) continue
        this.core.run(buildCreateTableSql(table))
      }
      const def = this.getChronicleTableDef()
      this.core.run(buildCreateTableSql(def))
      if (def.columns.length > 0 && oldRows.length > 0) {
        const cols = def.columns.map((c) => quoteIdent(c.name))
        const placeholders = def.columns.map(() => '?').join(', ')
        const sql = `INSERT INTO ${quoteIdent(CHRONICLE_TABLE_NAME)} (${cols.join(', ')}) VALUES (${placeholders})`
        let skippedRows = 0
        for (const row of oldRows) {
          const values = def.columns.map((c) => {
            const v = (row as Record<string, unknown>)[c.name]
            return v == null ? '' : String(v)
          })
          try {
            this.core.run(sql, values)
          } catch (e) {
            skippedRows++
            pushLog('warn', 'session', `切换模板回填纪要跳过冲突行: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
        if (skippedRows > 0) {
          this.toastNotifier?.warning(`切换模板后 ${skippedRows} 行纪要因不满足新结构被跳过`)
        }
      }
      this.writeBoundTemplate(template)
      if (id) this.writeTemplateId(id)
      const chat = this.chat.getChat()
      const targetId = chat.length - 1
      if (this.syncBridge && targetId >= 0) {
        this.syncBridge.removeAllSnapshots()
        this.syncBridge.writeCheckpoint(targetId, 'manual', this.currentTemplateId ?? undefined)
      }
      try {
        await refreshRuntimeWorldbook(this)
      } catch (e) {
        pushLog('error', 'session', `reinitWithTemplate 刷新世界书失败: ${e instanceof Error ? e.message : String(e)}`)
      }
      await this.chat.saveChat().catch((e) => {
        pushLog('warn', 'session', `reinitWithTemplate 保存聊天失败: ${e instanceof Error ? e.message : String(e)}`)
      })
      resetFillScheduler()
      notifyDataChanged()
    })
  }

  private initSessionTemplate(): void {
    const bound = this.readBoundTemplate()
    if (bound) {
      try {
        const boundId = this.readTemplateId()
        const cfg = this.getConfig()
        if (boundId && cfg.tableTemplate.presets.some((p) => p.id === boundId)) {
          this.initGameSession(bound, boundId)
        } else {
          this.initGameSession(bound, '__bound__')
        }
        return
      } catch (e) {
        pushLog('warn', 'session', `绑定模板加载失败，降级: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const templateId = this.readFrameTemplateId()
    if (templateId && templateId !== '__card__') {
      const cfg = this.getConfig()
      const preset = cfg.tableTemplate.presets.find((p) => p.id === templateId)
      if (preset) {
        try {
          this.initGameSession(preset.template, preset.id)
          return
        } catch (e) {
          pushLog('warn', 'session', `聊天模板加载失败，降级: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    let cardTemplate: CardTemplate | null = null
    let cardError = false
    try {
      cardTemplate = this.character.readTemplateFromCard()
    } catch (e) {
      cardError = true
      pushLog('warn', 'session', `角色卡模板异常: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (cardTemplate) {
      try {
        this.initGameSession(cardTemplate, '__card__')
        pushLog('info', 'session', '已加载角色卡内置模板')
        return
      } catch (e) {
        cardError = true
        pushLog('warn', 'session', `角色卡模板建表失败，降级: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (cardError) {
      this.toastNotifier?.warning('角色卡内置模板存在错误，已降级使用默认模板')
    }
    const fallback = this.resolveDefaultTemplatePreset()
    if (fallback) {
      try {
        this.initGameSession(fallback.template, fallback.id)
      } catch (e) {
        pushLog('error', 'session', `默认模板建表失败: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  private resolveDefaultTemplatePreset(): TableTemplatePreset | null {
    const tableTemplate = this.getConfig().tableTemplate
    const byId = (id: string) => tableTemplate.presets.find((p) => p.id === id)
    return byId(tableTemplate.activeId) ?? byId(tableTemplate.defaultId) ?? tableTemplate.presets[0] ?? null
  }

  private readFrameTemplateId(): string | undefined {
    if (!this.syncBridge) return undefined
    const repo = this.syncBridge.getRepo()
    const latestId = repo.findLatestFrameMessageId()
    if (latestId == null) return undefined
    const frame = repo.loadFrame(latestId)
    return frame?.templateId
  }

  loadFromChat(): boolean {
    if (!this.syncBridge) {
      throw new Error('session not initialized')
    }
    const result = this.syncBridge.load(this.template ?? undefined)
    this.dbLoadOk = result.ok
    if (!result.ok) {
      pushLog('warn', 'session', `数据库快照加载失败: ${result.warnings.join('; ')}`)
      return false
    }
    if (result.warnings.length > 0) {
      pushLog('warn', 'session', `数据库快照 schema 警告: ${result.warnings.join('; ')}`)
    }
    return true
  }

  private warnOnCriticalLoadWarnings(): void {
    const warnings = this.syncBridge?.lastLoadWarnings ?? []
    const critical = warnings.filter((w) => w.includes('无 checkpoint') || w.includes('快照重建失败') || w.includes('帧数据损坏') || w.includes('回放 SQL 失败'))
    if (critical.length > 0) {
      pushLog('error', 'session', `CN 数据可能丢失: ${critical.join('; ')}`)
      this.toastNotifier?.error(`CN 数据可能丢失（${critical.join('；')}）。请尽快在表格页导出快照备份。`)
    }
  }

  getLastLoadWarnings(): string[] {
    return this.syncBridge?.lastLoadWarnings ?? []
  }

  getLoadDiagnostic(): { snapshotIndex: number | null; snapshotCount: number; lastAiIndex: number | null; criticalWarnings: string[] } {
    const chat = this.chat.getChat()
    let lastAiIndex: number | null = null
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i]
      if (msg && !msg.is_user) {
        lastAiIndex = i
        break
      }
    }
    const warnings = this.syncBridge?.lastLoadWarnings ?? []
    const criticalWarnings = warnings.filter((w) => (
      w.includes('无 checkpoint') ||
      w.includes('快照重建失败') ||
      w.includes('帧数据损坏') ||
      w.includes('回放 SQL 失败')
    ))
    let snapshotIndex: number | null = null
    let snapshotCount = 0
    if (this.syncBridge) {
      const repo = this.syncBridge.getRepo()
      snapshotCount = repo.countFrames()
      const latest = repo.findLatestFrameMessageId()
      if (latest != null) {
        for (let i = latest; i >= 0; i--) {
          if (repo.loadFrame(i)?.checkpoint?.data) {
            snapshotIndex = i
            break
          }
        }
      }
    }
    return { snapshotIndex, snapshotCount, lastAiIndex, criticalWarnings }
  }

  listSnapshotIndices(): number[] {
    return this.syncBridge?.listSnapshotIndices() ?? []
  }

  exportSnapshot(): import('@shared/types/checkpoint-file').TableCheckpointFileV1 {
    return exportCheckpoint(this)
  }

  async importSnapshot(file: import('@shared/types/checkpoint-file').TableCheckpointFileV1): Promise<{ ok: boolean; error?: string }> {
    const valid = validateCheckpointFile(file)
    if (!valid.ok) return valid
    const repo = this.getSyncBridgeRepo()
    if (!repo || !this.syncBridge) {
      return { ok: false, error: 'session not initialized' }
    }
    try {
      this.syncBridge.applySnapshotExternal(file.tableSnapshot)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    this.writeBoundTemplate(file.templateSnapshot)
    this.template = file.templateSnapshot
    this.currentTemplateId = '__bound__'
    this.nameMapper = new NameMapper(file.templateSnapshot.tables)
    const targetId = this.getLastAiMessageId() ?? 0
    this.syncBridge.writeCheckpoint(targetId, 'import', this.currentTemplateId ?? undefined)
    try {
      await this.chat.saveChat()
    } catch (e) {
      pushLog('warn', 'session', `快照导入后保存失败: ${e instanceof Error ? e.message : String(e)}`)
    }
    notifyDataChanged()
    this.toastNotifier?.info('表格数据与模板已随快照导入')
    return { ok: true }
  }

  recoverSnapshotAt(index: number): boolean {
    if (!this.syncBridge) {
      throw new Error('session not initialized')
    }
    const result = this.syncBridge.loadSnapshotAt(index)
    if (!result.ok) {
      pushLog('warn', 'session', `手动恢复快照失败: ${result.warnings.join('; ')}`)
      return false
    }
    this.dbLoadOk = true
    const chat = this.chat.getChat()
    const lastMsgId = chat.length - 1
    if (lastMsgId >= 0) {
      this.syncBridge.writeCheckpoint(lastMsgId, 'manual', this.currentTemplateId ?? undefined)
    }
    notifyDataChanged()
    this.toastNotifier?.info(`已恢复到第 ${index + 1} 楼状态并保存`)
    return true
  }

  private guardPersist(): boolean {
    if (this.dbLoadOk) return true
    if ((this.syncBridge?.countSnapshots() ?? 0) === 0) return true
    pushLog('error', 'session', '数据库快照加载失败（无 checkpoint 基线），已拒绝写入，避免空库覆盖旧帧')
    if (!this.persistBlockedWarned) {
      this.persistBlockedWarned = true
      this.toastNotifier?.warning('数据库加载失败，已暂停写入保护数据。请查看 Debug 页日志或导出快照备份。')
    }
    return false
  }

  saveToChat(messageId: number): void {
    if (!this.syncBridge) {
      throw new Error('session not initialized')
    }
    if (!this.guardPersist()) return
    const cfg = this.config.read()
    this.ensureBoundTemplate()
    this.syncBridge.persistManual(messageId, {
      strategy: cfg.snapshotStrategy,
      retainFloors: cfg.retainFloors,
      interval: cfg.checkpointInterval,
      templateId: this.currentTemplateId ?? undefined
    })
    notifyDataChanged()
  }

  getBoundTemplate(): CardTemplate | null {
    return this.readBoundTemplate()
  }

  private readBoundTemplate(): CardTemplate | null {
    const raw = this.chat.readChatMetadata('CN_TEMPLATE')
    if (!raw || typeof raw !== 'object') return null
    return raw as CardTemplate
  }

  private writeBoundTemplate(template: CardTemplate): void {
    this.chat.writeChatMetadata('CN_TEMPLATE', template)
  }

  private readTemplateId(): string | null {
    const raw = this.chat.readChatMetadata('CN_TEMPLATE_ID')
    return typeof raw === 'string' && raw.length > 0 ? raw : null
  }

  private writeTemplateId(id: string): void {
    this.chat.writeChatMetadata('CN_TEMPLATE_ID', id)
  }

  getBoundTemplateId(): string | null {
    return this.readTemplateId()
  }

  ensureBoundTemplate(): void {
    if (!this.template) return
    if (this.readBoundTemplate() != null) return
    if (this.hasActualTableData()) return
    this.writeBoundTemplate(this.template)
    const currentId = this.currentTemplateId
    if (currentId && this.getConfig().tableTemplate.presets.some((p) => p.id === currentId)) {
      this.writeTemplateId(currentId)
    }
  }

  private hasActualTableData(): boolean {
    const names = this.core.listTables().filter((n) => !n.startsWith('sqlite_') && n !== CHRONICLE_TABLE_NAME)
    return names.some((n) => {
      const r = this.core.exec(`SELECT COUNT(*) AS c FROM ${quoteIdent(n)}`)
      return (r[0]?.rows[0]?.c as number) > 0
    })
  }

  unbindBoundTemplate(): void {
    this.chat.writeChatMetadata('CN_TEMPLATE', undefined)
    this.chat.writeChatMetadata('CN_TEMPLATE_ID', undefined)
  }

  persistAfterFill(messageId: number, operations: MutationOperation[]): void {
    if (!this.syncBridge) return
    if (!this.guardPersist()) return
    const repo = this.getSyncBridgeRepo()
    if (!repo) return
    const cfg = this.config.read()
    this.ensureBoundTemplate()
    const ctx = createPersistContext(repo, this.core)
    persistFill(ctx, messageId, operations, {
      strategy: cfg.snapshotStrategy,
      retainFloors: cfg.retainFloors,
      templateId: this.currentTemplateId ?? undefined
    })
    notifyDataChanged()
  }

  finishFillBucket(lastFloor: number): void {
    if (!this.syncBridge) return
    if (!this.guardPersist()) return
    const cfg = this.config.read()
    if (cfg.snapshotStrategy === 'latest-only') return
    const repo = this.getSyncBridgeRepo()
    if (!repo) return
    this.ensureBoundTemplate()
    const ctx = createPersistContext(repo, this.core)
    writeBucketCheckpoint(ctx, lastFloor, {
      interval: cfg.checkpointInterval,
      templateId: this.currentTemplateId ?? undefined
    })
    if (cfg.snapshotStrategy === 'retain-recent') {
      retainRecentFrames(ctx, cfg.retainFloors)
    }
  }

  private getLastAiMessageId(): number | null {
    const chat = this.chat.getChat()
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i]
      if (msg && !msg.is_user && !msg.is_system) {
        return i
      }
    }
    return null
  }

  private regenerateHasNoOutput(lastAiId: number, lastAiMes: string): boolean {
    const sp = getStreamingProcessor()
    if (sp && sp.isStopped && !sp.isFinished) {
      return true
    }
    const chat = this.chat.getChat()
    let curLastAiId = -1
    let curLastAiMes = ''
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i]
      if (msg && !msg.is_user && !msg.is_system) {
        curLastAiId = i
        curLastAiMes = msg.mes ?? ''
        break
      }
    }
    if (curLastAiId < lastAiId) {
      return true
    }
    if (curLastAiId === lastAiId && curLastAiMes === lastAiMes) {
      return true
    }
    return false
  }

  getLastUserIdx(): number {
    const chat = this.chat.getChat()
    for (let i = chat.length - 1; i >= 0; i--) {
      const msg = chat[i]
      if (msg && msg.is_user) {
        return i
      }
    }
    return -1
  }

  private appendManualLog(statements: string[], params?: (string | number | null)[][]): void {
    if (!this.syncBridge) return
    if (!this.guardPersist()) return
    const targetId = this.getLastAiMessageId()
    if (targetId == null) return
    this.syncBridge.appendManualSqlLog(targetId, statements, params)
    notifyDataChanged()
  }

  getConfig(): CranialNerveConfig {
    return this.config.read()
  }

  getChronicleTableDef(): TableDef {
    return this.config.read().chronicleTableDef ?? getGatewayDefaultChronicleTable() ?? { name: CHRONICLE_TABLE_NAME, displayName: '纪要表', columns: [] }
  }

  saveConfig(config: CranialNerveConfig): void {
    const ok = this.config.write(config)
    if (ok) {
      this.configWriteWarned = false
      return
    }
    if (!this.configWriteWarned) {
      this.configWriteWarned = true
      this.toastNotifier?.warning('配置保存失败：宿主未提供持久化接口，改动不会被保存')
    }
  }

  getActiveAiPreset(): AiPreset | null {
    const cfg = this.config.read()
    return cfg.aiPresets.find((p) => p.id === cfg.activeAiPresetId) ?? null
  }

  getAiPresetForScene(scenePresetId: string): AiPreset | null {
    const cfg = this.config.read()
    if (scenePresetId) {
      const scenePreset = cfg.aiPresets.find((p) => p.id === scenePresetId)
      if (scenePreset) return scenePreset
    }
    return this.getActiveAiPreset()
  }

  getActivePromptPreset(): ScenePreset | null {
    const cfg = this.config.read()
    const scene = cfg.prompt.tableEdit
    return scene.presets.find((p) => p.id === scene.activeId) ?? scene.presets[0] ?? null
  }

  getActiveSegments(scene: PromptSceneKey): PromptSegment[] {
    const cfg = this.config.read()
    const sc = cfg.prompt[scene]
    const preset = sc.presets.find((p) => p.id === sc.activeId) ?? sc.presets[0]
    return preset?.segments ?? []
  }

  async listModels(preset: AiPreset): Promise<string[]> {
    return this.config.listModels(preset, this.getConfig().pending.listModelsTimeoutMs)
  }

  getTableData(tableName: string): QueryResult[] {
    if (!this.core.isReady) return []
    return this.core.exec(`SELECT * FROM "${tableName.replace(/"/g, '""')}"`)
  }

  getTableRowsWithRowid(tableName: string): QueryResult[] {
    if (!this.core.isReady) return []
    const safe = tableName.replace(/"/g, '""')
    return this.core.exec(`SELECT rowid AS __rowid__, * FROM "${safe}"`)
  }

  updateCell(tableName: string, rowid: number, column: string, value: string): boolean {
    const safeTable = tableName.replace(/"/g, '""')
    const safeCol = column.replace(/"/g, '""')
    const sql = `UPDATE "${safeTable}" SET "${safeCol}" = ? WHERE rowid = ?`
    this.core.run(sql, [value, rowid])
    const modified = this.core.getRowsModified() > 0
    this.appendManualLog([sql], [[value, rowid]])
    return modified
  }

  deleteRow(tableName: string, rowid: number): void {
    const safe = tableName.replace(/"/g, '""')
    const sql = `DELETE FROM "${safe}" WHERE rowid = ?`
    this.core.run(sql, [rowid])
    this.appendManualLog([sql], [[rowid]])
  }

  insertRow(tableName: string, values: Record<string, string>): void {
    if (Object.keys(values).length === 0) {
      throw new Error(`表「${tableName}」没有列，无法插入空行`)
    }
    const safeTable = tableName.replace(/"/g, '""')
    const cols = Object.keys(values).map((c) => `"${c.replace(/"/g, '""')}"`)
    const placeholders = cols.map(() => '?').join(', ')
    const sql = `INSERT INTO "${safeTable}" (${cols.join(', ')}) VALUES (${placeholders})`
    this.core.run(sql, Object.values(values))
    this.appendManualLog([sql], [Object.values(values)])
  }

  listTables(): string[] {
    if (!this.core.isReady) return []
    return this.core.listTables()
  }

  getTableDef(tableName: string): TableDef | null {
    return this.template?.tables.find((t) => t.name === tableName) ?? null
  }

  getTableEditor(): TableEditor {
    if (!this.tableEditor) {
      throw new Error('session not initialized')
    }
    return this.tableEditor
  }

  getNameMapper(): NameMapper | null {
    return this.nameMapper
  }

  getTemplate(): CardTemplate | null {
    return this.template
  }

  getCardTemplate(): CardTemplate | null {
    try {
      return this.character.readTemplateFromCard()
    } catch {
      return null
    }
  }

  getDefaultTemplate(): CardTemplate | null {
    return getGatewayDefaultTemplate()
  }

  getDefaultChronicleTable(): TableDef | null {
    return getGatewayDefaultChronicleTable()
  }

  getCurrentTemplateId(): string | null {
    return this.currentTemplateId
  }

  getChronicleRecaller(): ChronicleRecaller | null {
    return this.chronicleRecaller
  }

  getWriteQueue(): WriteQueue {
    return this.writeQueue
  }

  getSyncBridgeRepo(): import('@db/sqlite/storage-frame-repo').FrameRepo | null {
    return this.syncBridge?.getRepo() ?? null
  }

  applySnapshot(snapshot: import('@shared/types/table').DatabaseSnapshot): void {
    if (!this.syncBridge) {
      throw new Error('session not initialized')
    }
    this.syncBridge.applySnapshotExternal(snapshot)
    notifyDataChanged()
  }

  async runManualRefill(opts?: ExecuteFillOptions): Promise<import('./table/retry-loop').RunResult> {
    return runManualFill(this, { ...opts, clearBeforeFill: true, clearTables: opts?.targetTables ?? [], skipFloors: 0, suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
  }

  async runManualCatchUp(opts?: ManualCatchUpOptions): Promise<import('./table/retry-loop').RunResult> {
    return runManualCatchUp(this, { ...opts, suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
  }

  async runManualChronicleFill(opts?: ExecuteFillOptions): Promise<import('./table/retry-loop').RunResult> {
    return runManualFill(this, { ...opts, runMode: opts?.runMode ?? 'chronicle', skipFloors: 0, suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
  }

  async runManualChronicleCatchUp(opts?: ManualCatchUpOptions): Promise<import('./table/retry-loop').RunResult> {
    return runManualCatchUp(this, { ...opts, runMode: opts?.runMode ?? 'chronicle', suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
  }

  runWrite<T>(task: () => Promise<T> | T): Promise<T> {
    return this.writeQueue.enqueue(() => Promise.resolve(task()))
  }

  async applyChronicleTableDef(def: TableDef): Promise<void> {
    await this.runWrite(async () => {
      const hasChronicle = this.core.listTables().includes(CHRONICLE_TABLE_NAME)
      const oldRows = hasChronicle ? (this.getTableRowsWithRowid(CHRONICLE_TABLE_NAME)[0]?.rows ?? []) : []
      let skippedRows = 0
      this.core.transaction(() => {
        this.core.run(`DROP TABLE IF EXISTS ${quoteIdent(CHRONICLE_TABLE_NAME)}`)
        this.core.run(buildCreateTableSql(def))
        if (def.columns.length > 0) {
          const cols = def.columns.map((c) => quoteIdent(c.name))
          const placeholders = def.columns.map(() => '?').join(', ')
          const sql = `INSERT INTO ${quoteIdent(CHRONICLE_TABLE_NAME)} (${cols.join(', ')}) VALUES (${placeholders})`
          for (const row of oldRows) {
            const values = def.columns.map((c) => {
              const v = (row as Record<string, unknown>)[c.name]
              return v == null ? '' : String(v)
            })
            try {
              this.core.run(sql, values)
            } catch (e) {
              skippedRows++
              pushLog('warn', 'session', `applyChronicleTableDef 跳过冲突行: ${e instanceof Error ? e.message : String(e)}`)
            }
          }
        }
      })
      if (skippedRows > 0) {
        this.toastNotifier?.warning(`纪要表结构变更，${skippedRows} 行数据不满足新约束被跳过`)
      }
      const cfg = this.getConfig()
      cfg.chronicleTableDef = def
      this.saveConfig(cfg)
      const chat = this.chat.getChat()
      const lastMsgId = chat.length - 1
      if (lastMsgId >= 0 && this.syncBridge) {
        this.ensureBoundTemplate()
        this.syncBridge.writeCheckpoint(lastMsgId, 'manual', this.currentTemplateId ?? undefined)
      }
      try {
        await refreshRuntimeWorldbook(this)
        await this.chat.saveChat()
      } catch (e) {
        pushLog('error', 'session', `applyChronicleTableDef 刷新世界书失败: ${e instanceof Error ? e.message : String(e)}`)
      }
      notifyDataChanged()
    })
  }

  async resetChatData(): Promise<void> {
    await this.runWrite(() => clearChatData(this))
    this.regenerateFillPending = false
    this.regenerateState = null
    await this.reloadForChatChange()
  }

  setProgressNotifier(fn: ProgressStarter): void {
    this.progressNotifier = fn
  }

  getProgressNotifier(): ProgressStarter | undefined {
    return this.progressNotifier
  }

  setToastNotifier(fn: ToastNotifier): void {
    this.toastNotifier = fn
  }

  getToastNotifier(): ToastNotifier | undefined {
    return this.toastNotifier
  }

  setRecallCardRenderer(fn: (msgId: number) => void): void {
    this.recallCardRenderer = fn
  }
}

let sessionInstance: CranialNerveSession | null = null

export function getSession(): CranialNerveSession {
  if (!sessionInstance) {
    sessionInstance = new CranialNerveSession()
  }
  return sessionInstance
}
