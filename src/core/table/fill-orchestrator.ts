import type { CranialNerveSession } from '../session'
import { buildTableEditPrompt, buildChronicleGenPrompt, buildMergedPrompt } from './prompt-builder'
import type { PromptContext, RunResult, FillProgressFn } from './retry-loop'
import { refreshRuntimeWorldbook, getRuntimeWorldbookEntries, CN_RUNTIME_WORLD } from '../worldbook/runtime-worldbook'
import { CHRONICLE_TABLE_NAME } from '@shared/constants/chronicle'
import { getDefaultChronicleTable } from '@db/gateways/template'
import { getTimePromptDescription } from '../time'
import { scanEntries } from '../worldbook/entry-scanner'
import type { ScanEntry } from '@shared/types/worldbook-scanner'
import { pushLog } from '@shared/log-buffer'
import type { WorldInfoEntry } from '@shared/types/worldbook'
import { getHostContext, getStreamingProcessor } from '@db/gateways/host-context'
import { getPersonaDescription, getCharDescription, getUserName } from '@db/gateways/host-state'
import type { TableDef } from '@shared/types/table'
import type { PromptSegment } from '@shared/types/config'
import { buildSnapshotFromCore } from '@db/sqlite/snapshot-builder'
import { quoteIdent } from '@shared/template-builder'
import type { MutationOperation, SqlBatchOperation } from '@shared/types/storage-frame'
import { sqlMentionsTable } from './sql-mentions'
import { resolveFloorSeq, lookupFloorSeq, recordFloorSeq, formatChronicleKey } from './chronicle-keymap'
import { extractChronicleKeySeq } from './sql-executor'
import { isGreetingFloor } from '@shared/chat-role'
import { stripKeyLineFromMes } from '@shared/recall-payload'
import { notifyDataChanged } from '../data-version'

let tableCountSinceLastFill = 0
let chronicleCountSinceLastFill = 0
let fillInProgress = false
let fillRunMode: FillRunMode | null = null
let lastGenerationWasStopped = false
let lastAiLenAtStart: number | null = null
let fillChain: Promise<unknown> = Promise.resolve()

export interface FillProgressState {
	tick: number
	currentBucket: number
	totalBuckets: number
	tableFloor: number | null
	chronicleFloor: number | null
	tokenWarn: { estimatedTokens: number; maxTokens: number } | null
}

let fillProgressState: FillProgressState | null = null

const fillStateSubscribers: Array<(busy: boolean, runMode: FillRunMode | null, progress: FillProgressState | null) => void> = []

export function subscribeFillState(cb: (busy: boolean, runMode: FillRunMode | null, progress: FillProgressState | null) => void): () => void {
	fillStateSubscribers.push(cb)
	return () => {
		const idx = fillStateSubscribers.indexOf(cb)
		if (idx >= 0) fillStateSubscribers.splice(idx, 1)
	}
}

export function getFillState(): { busy: boolean, runMode: FillRunMode | null, progress: FillProgressState | null } {
	return { busy: fillInProgress, runMode: fillRunMode, progress: fillProgressState }
}

function notifyFillState(): void {
	for (const fn of fillStateSubscribers) {
		try { fn(fillInProgress, fillRunMode, fillProgressState) } catch {}
	}
}

function fillProgressStateTick(): number {
	return fillProgressState?.tick ?? 0
}

function getLastAiLength(session: CranialNerveSession): number | null {
	const chat = session.chat.getChat()
	for (let i = chat.length - 1; i >= 0; i--) {
		const m = chat[i]
		if (m && !m.is_user && !m.is_system) {
			return m.mes?.length ?? 0
		}
	}
	return null
}

export function snapshotLastAiLength(session: CranialNerveSession): void {
	lastAiLenAtStart = getLastAiLength(session)
}

export function markGenerationStopped(): void {
	lastGenerationWasStopped = true
}

export function resetGenerationStopped(): void {
	lastGenerationWasStopped = false
}

export function resetFillScheduler(): void {
	tableCountSinceLastFill = 0
	chronicleCountSinceLastFill = 0
}

export function isFillInProgress(): boolean {
	return fillInProgress
}

function isAbortError(e: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) {
		return true
	}
	if (e instanceof DOMException && e.name === 'AbortError') {
		return true
	}
	return false
}

export function combineSignals(...signals: (AbortSignal | undefined)[]): { signal?: AbortSignal; dispose(): void } {
	const valid = signals.filter((s): s is AbortSignal => !!s)
	if (valid.length === 0) return { dispose: () => {} }
	if (valid.length === 1) return { signal: valid[0], dispose: () => {} }
	const ctrl = new AbortController()
	for (const s of valid) {
		if (s.aborted) {
			ctrl.abort(s.reason)
			return { signal: ctrl.signal, dispose: () => {} }
		}
	}
	const handlers: Array<[AbortSignal, () => void]> = []
	for (const s of valid) {
		const handler = () => ctrl.abort(s.reason)
		handlers.push([s, handler])
		s.addEventListener('abort', handler, { once: true })
	}
	return {
		signal: ctrl.signal,
		dispose: () => {
			for (const [s, h] of handlers) s.removeEventListener('abort', h)
		},
	}
}

export type FillRunMode = 'table' | 'chronicle' | 'merged'

const ESTIMATED_TOKENS_PER_FLOOR = 400

export interface ExecuteFillOptions {
	runMode?: FillRunMode
	fillCfgSource?: 'table' | 'chronicle'
	targetTables?: string[]
	contextDepth?: number
	skipFloors?: number
	batchSize?: number
	extraHint?: string
	conversationText?: string
	clearBeforeFill?: boolean
	clearTables?: string[]
	onProgress?: FillProgressFn
	messages?: SillyTavernChatMessage[]
	suppressProgressNotifier?: boolean
	signal?: AbortSignal
}

async function executeFill(session: CranialNerveSession, opts?: ExecuteFillOptions): Promise<RunResult> {
	const run = () => executeFillNow(session, opts)
	return await new Promise<RunResult>((resolve, reject) => {
		fillChain = fillChain.then(async () => {
			try {
				resolve(await run())
			} catch (e) {
				reject(e)
			}
		})
	})
}

async function executeFillNow(session: CranialNerveSession, opts?: ExecuteFillOptions): Promise<RunResult> {
	if (fillInProgress) {
		pushLog('warn', 'fill', '已有填表进行中，跳过本次触发')
		return { ok: false, attempts: 0, error: 'fill in progress', errorCategory: 'conflict' }
	}
	const cfg = session.getConfig()
	const runMode = opts?.runMode ?? 'table'

	const fillCfgSource = opts?.fillCfgSource ?? (runMode === 'chronicle' ? 'chronicle' : 'table')
	const presetId = runMode === 'chronicle'
		? cfg.chronicleGenPresetId
		: runMode === 'merged'
			? (fillCfgSource === 'chronicle' ? cfg.chronicleGenPresetId : cfg.tableFillPresetId)
			: cfg.tableFillPresetId
	const preset = session.getAiPresetForScene(presetId)
	if (!preset) {
		return { ok: false, attempts: 0, error: 'no active AI preset', errorCategory: 'config' }
	}

	const template = session.getTemplate()
	const activeTables = (template?.tables ?? []).filter((t) => t.enabled !== false)
	const needsTables = runMode === 'table' || runMode === 'merged'
	if (needsTables && activeTables.length === 0) {
		return { ok: false, attempts: 0, error: 'no template loaded', errorCategory: 'config' }
	}

	const config = session.getConfig()
	const chatMessages = session.chat.getChat()

	const fillCfg = fillCfgSource === 'chronicle' ? config.chronicleFill : config.tableFill

	const contextDepth = opts?.contextDepth != null
		? (opts.contextDepth > 0 ? opts.contextDepth : 10)
		: (fillCfg.contextDepth > 0 ? fillCfg.contextDepth : 10)

	const skipFloors = Math.max(0, opts?.skipFloors != null ? opts.skipFloors : (fillCfg.skipFloors || 0))
	const allAiMessages = chatMessages.filter((m) => !m.is_user && !m.is_system && !isGreetingFloor(chatMessages, m))

	let effectiveMessages = chatMessages
	if (skipFloors > 0 && allAiMessages.length > skipFloors) {
		const cutoffMsg = allAiMessages[allAiMessages.length - 1 - skipFloors]
		if (cutoffMsg) {
			const cutoffGlobalIndex = chatMessages.indexOf(cutoffMsg)
			if (cutoffGlobalIndex >= 0) {
				effectiveMessages = chatMessages.slice(0, cutoffGlobalIndex + 1)
			}
		}
	}

	const batchSize = Math.max(1, opts?.batchSize != null ? opts.batchSize : (fillCfg.batchSize || 10))
	const userName = getUserName()
	let messagesToProcess: typeof chatMessages
	if (opts?.messages != null) {
		messagesToProcess = opts.messages
	} else {
		const effAiIdx: number[] = []
		for (let i = 0; i < effectiveMessages.length; i++) {
			if (!effectiveMessages[i]!.is_user && !effectiveMessages[i]!.is_system && !isGreetingFloor(chatMessages, effectiveMessages[i]!)) effAiIdx.push(i)
		}
		const takeCount = contextDepth > 0 ? Math.min(contextDepth, effAiIdx.length) : effAiIdx.length
		if (takeCount === 0 || effAiIdx.length === 0) {
			messagesToProcess = []
		} else {
			const startAi = effAiIdx[effAiIdx.length - takeCount]!
			const lastAi = effAiIdx[effAiIdx.length - 1]!
			let startMsg = startAi
			if (startMsg > 0 && effectiveMessages[startMsg - 1]!.is_user) startMsg = startMsg - 1
			messagesToProcess = effectiveMessages.slice(startMsg, lastAi + 1)
		}
	}
	const aiIndices: number[] = []
	for (let i = 0; i < messagesToProcess.length; i++) {
		if (!messagesToProcess[i]!.is_user && !messagesToProcess[i]!.is_system && !isGreetingFloor(chatMessages, messagesToProcess[i]!)) aiIndices.push(i)
	}
	const buckets: typeof messagesToProcess[] = []
	const bucketEndsWithUser: boolean[] = []
	for (let i = 0; i < aiIndices.length; i += batchSize) {
		const batchAi = aiIndices.slice(i, i + batchSize)
		const firstAi = batchAi[0]!
		const lastAi = batchAi[batchAi.length - 1]!
		let start = firstAi
		if (start > 0 && messagesToProcess[start - 1]!.is_user) start = start - 1
		const isLastBatch = i + batchSize >= aiIndices.length
		const endsWithUser = isLastBatch && messagesToProcess.length > lastAi + 1
		buckets.push(messagesToProcess.slice(start, endsWithUser ? messagesToProcess.length : lastAi + 1))
		bucketEndsWithUser.push(endsWithUser)
	}
	if (buckets.length === 0) {
		return { ok: false, attempts: 0, error: 'no messages to fill', errorCategory: 'conflict' }
	}
	const totalBuckets = buckets.length

	const tableSegments = (runMode === 'table' || runMode === 'merged') ? session.getActiveSegments('tableEdit') : []
	const chronicleSegments = (runMode === 'chronicle' || runMode === 'merged') ? session.getActiveSegments('chronicleGen') : []
	const chronicleTableDef = config.chronicleTableDef ?? getDefaultChronicleTable() ?? { name: CHRONICLE_TABLE_NAME, displayName: '纪要表', columns: [] }
	const chronicleSendLatestRows = config.chronicleFill.chronicleSendLatestRows
	const tableDefs: TableDef[] = activeTables
	const defaultTargetTables = activeTables.map((t) => t.name)
	const targetTables = opts?.targetTables != null ? opts.targetTables : defaultTargetTables

	const timeFormat = getTimePromptDescription(session.getChatToken())
	const personaDescription = getPersonaDescription()
	const charDescription = getCharDescription()

	const editor = session.getTableEditor()
	session.ensureBoundTemplate()

	const clearBeforeFill = opts?.clearBeforeFill === true
	const clearTables = opts?.clearTables ?? []
	const refillSnapshot = clearBeforeFill && clearTables.length > 0 ? buildSnapshotFromCore(session.core) : null

	const starter = opts?.suppressProgressNotifier ? undefined : session.getProgressNotifier()
	const progressText = clearBeforeFill
		? '正在重填选中表...'
		: runMode === 'chronicle'
			? '正在生成纪要...'
			: runMode === 'merged'
				? '正在更新表格与生成纪要...'
				: '正在更新表格...'
	const progress = starter?.(progressText)
	const fillAbort = combineSignals(session.getTaskAbortSignal(), opts?.signal ?? progress?.abortSignal)

	fillInProgress = true
	fillRunMode = runMode
	fillProgressState = null
	notifyFillState()
	let lastResult: RunResult = { ok: false, attempts: 0, error: 'no bucket run' }
	let deleteStatements: string[] = []
	try {
		if (clearBeforeFill && clearTables.length > 0) {
			deleteStatements = clearTables.map((t) => `DELETE FROM ${quoteIdent(t)}`)
			try {
				session.core.transaction(() => {
					for (const stmt of deleteStatements) {
						session.core.run(stmt)
					}
				})
			} catch (e) {
				if (refillSnapshot) session.applySnapshot(refillSnapshot)
				progress?.fail(e instanceof Error ? e.message : String(e))
				pushLog('error', 'fill', `重填清理失败: ${e instanceof Error ? e.message : String(e)}`)
				return { ok: false, attempts: 0, error: e instanceof Error ? e.message : String(e) }
			}
		}

		for (let b = 0; b < totalBuckets; b++) {
			if (opts?.signal?.aborted) {
				throw new DOMException('Aborted', 'AbortError')
			}
			const batch = buckets[b]!
			const conversationText = batch
				.map((m) => `${m.is_user ? userName : 'Assistant'}: ${m.is_user ? stripKeyLineFromMes(String(m.mes ?? '')) : m.mes}`)
				.join('\n')
			const worldbookContent = await buildWorldbookContext(session, conversationText)
			let filledSegments: PromptSegment[]
			if (runMode === 'chronicle') {
				filledSegments = buildChronicleGenPrompt(session.core, {
					chronicleTableDef,
					chronicleSendLatestRows,
					worldbookContent,
					conversationText,
					timeFormat,
					segments: chronicleSegments,
					extraHint: opts?.extraHint,
					personaDescription,
					charDescription
				})
			} else if (runMode === 'merged') {
				filledSegments = buildMergedPrompt(session.core, {
					tableDefs,
					targetTables,
					chronicleTableDef,
					chronicleSendLatestRows,
					worldbookContent,
					conversationText,
					timeFormat,
					tableSegments,
					chronicleSegments,
					extraHint: opts?.extraHint,
					personaDescription,
					charDescription
				})
			} else {
				filledSegments = buildTableEditPrompt(session.core, {
					tableDefs,
					targetTables,
					worldbookContent,
					conversationText,
					timeFormat,
					segments: tableSegments,
					extraHint: opts?.extraHint,
					personaDescription,
					charDescription
				})
			}
			const promptCtx: PromptContext = {
				segments: filledSegments,
				userPrompt: runMode === 'chronicle' ? '请根据以上故事内容生成纪要。' : runMode === 'merged' ? '请根据以上故事内容执行上述所有数据库操作。每轮必须同时包含该轮表格变更语句（该轮确实无表格变化时只写纪要）与一条对 cn_chronicle 表的 INSERT，sql 不允许为空字符串。' : '请根据以上故事内容更新数据库表格。',
				clientConfig: { baseURL: preset.baseURL, apiKey: preset.apiKey, customIncludeBody: preset.customIncludeBody, customExcludeBody: preset.customExcludeBody, customIncludeHeaders: preset.customIncludeHeaders, responseFormat: preset.responseFormat },
				params: {
					model: preset.model,
					max_tokens: preset.maxTokens,
					temperature: preset.temperature,
					top_p: preset.topP,
					frequency_penalty: preset.frequencyPenalty,
					presence_penalty: preset.presencePenalty,
					seed: preset.seed ?? undefined,
					stream: preset.stream,
				},
				callOptions: {
					timeoutMs: config.pending.aiCallTimeoutMs,
					timeoutRetries: config.pending.aiTimeoutRetries,
					scene: runMode === 'chronicle' ? 'chronicle-gen' : runMode === 'merged' ? 'merged-fill' : 'table-fill'
				}
			}
			const batchLastMsg = batch[batch.length - 1]!
			const bucketFloor = chatMessages.indexOf(batchLastMsg)
			const bucketAiFloors: number[] = []
			for (let i = 0; i < batch.length; i++) {
				const m = batch[i]
				if (m && !m.is_user && !m.is_system) {
					const gi = chatMessages.indexOf(m)
					if (gi >= 0) bucketAiFloors.push(gi)
				}
			}
			const chatRefAtBucket = session.chat.getChat()
			const bucketOps: MutationOperation[] = []
			pushLog('info', 'fill', `填表 bucket ${b + 1}/${totalBuckets}（末楼 ${bucketFloor}，模式 ${runMode}）`)
			const estimatedOutputTokens = bucketAiFloors.length * ESTIMATED_TOKENS_PER_FLOOR
			const tokenWarn = preset.maxTokens != null && estimatedOutputTokens > preset.maxTokens
				? { estimatedTokens: estimatedOutputTokens, maxTokens: preset.maxTokens }
				: null
			if (tokenWarn) {
				fillProgressState = {
					tick: fillProgressStateTick() + 1,
					currentBucket: b + 1,
					totalBuckets,
					tableFloor: readFillProgress(session)?.tableFloor ?? null,
					chronicleFloor: readFillProgress(session)?.chronicleFloor ?? null,
					tokenWarn,
				}
				notifyFillState()
			}
			const result = await session.getWriteQueue().enqueue(async () => {
				const floorSeqs = runMode === 'chronicle' || runMode === 'merged'
					? bucketAiFloors.map((fi) => resolveFloorSeq(session, fi))
					: undefined
				const r = await editor.run(promptCtx, {
					maxRetries: fillCfg.maxRetries,
					signal: fillAbort.signal,
					onProgress: opts?.onProgress ? (p, d) => opts.onProgress!(p, { ...d, currentBucket: b + 1, totalBuckets }) : undefined,
					expectedSqlObjects: bucketAiFloors.length,
					requireChronicleInsert: runMode === 'chronicle' || runMode === 'merged',
					runMode,
					floorSeqs,
				})
				if (!r.ok) return r
				if (session.chat.getChat() !== chatRefAtBucket) {
					pushLog('error', 'fill', `聊天已切换，中止填表（bucket ${b + 1}/${totalBuckets}）`)
					return { ok: false, attempts: r.attempts, error: '聊天已切换，填表已中止' }
				}
				if (b === 0 && deleteStatements.length > 0) {
					const deleteOp: MutationOperation = { kind: 'sql_batch', statements: deleteStatements, reason: 'manual_refill' }
					bucketOps.push(deleteOp)
					if (session.chat.getChat() === chatRefAtBucket) {
						session.persistAfterFill(bucketFloor, [deleteOp])
					}
				}
				if (r.sqls) {
					for (let k = 0; k < r.sqls.length; k++) {
						const sql = r.sqls[k]!
						if (!sql.trim()) continue
						const floorId = bucketAiFloors[k]
						if (floorId == null || floorId < 0) continue
						if (sqlMentionsTable(sql, CHRONICLE_TABLE_NAME)) {
							const newSeq = extractChronicleKeySeq(sql)
							const oldSeq = lookupFloorSeq(session, floorId)
							if (oldSeq != null && oldSeq !== newSeq) {
								try {
									session.core.run(`DELETE FROM ${quoteIdent(CHRONICLE_TABLE_NAME)} WHERE key = '${formatChronicleKey(oldSeq)}'`)
									if (newSeq != null) recordFloorSeq(session, floorId, newSeq)
								} catch (e) {
									pushLog('warn', 'fill', `删除该层旧纪要失败 floor=${floorId}: ${e instanceof Error ? e.message : String(e)}`)
								}
							}
						}
						const ops: MutationOperation[] = []
						for (const reason of reasonsForSql(runMode, sql, targetTables)) {
							ops.push({ kind: 'sql_batch', statements: [sql], reason })
						}
						if (ops.length === 0) continue
						bucketOps.push(...ops)
						if (session.chat.getChat() === chatRefAtBucket) {
							session.persistAfterFill(bucketEndsWithUser[b] ? bucketFloor : floorId, ops)
						} else {
							pushLog('warn', 'fill', `聊天已切换，丢弃 bucket ${b + 1} 的落帧`)
						}
					}
				}
				if (session.chat.getChat() === chatRefAtBucket) {
					session.finishFillBucket(bucketFloor)
				}
				return r
			})
			lastResult = result
			if (!result.ok) {
				if (opts?.signal?.aborted || progress?.abortSignal?.aborted) {
					pushLog('info', 'fill', '填表被用户终止')
					return { ok: false, attempts: lastResult.attempts, error: 'aborted' }
				}
				if (refillSnapshot) {
					session.applySnapshot(refillSnapshot)
					progress?.fail(`${result.error ?? '填表失败'}（已回滚到填表前，期间手动编辑丢失）`)
					return result
				}
				progress?.fail(result.error ?? '填表失败')
				return result
			}
			const scenes = new Set<'table' | 'chronicle'>()
			if (runMode === 'table') scenes.add('table')
			else if (runMode === 'chronicle') scenes.add('chronicle')
			else {
				for (const op of bucketOps) {
					if (op.kind !== 'sql_batch') continue
					if (op.reason === 'ai_fill_table') scenes.add('table')
					if (op.reason === 'ai_fill_chronicle') scenes.add('chronicle')
				}
			}
			for (const s of scenes) updateFillProgress(session, s, bucketFloor)
			if (runMode === 'merged') updateFillProgress(session, 'merged', bucketFloor)
			if (runMode === 'table' || runMode === 'merged') {
				for (const t of targetTables) updateTableFloorProgress(session, t, bucketFloor)
			}
			fillProgressState = {
				tick: fillProgressStateTick() + 1,
				currentBucket: b + 1,
				totalBuckets,
				tableFloor: readFillProgress(session)?.tableFloor ?? null,
				chronicleFloor: readFillProgress(session)?.chronicleFloor ?? null,
				tokenWarn,
			}
			notifyFillState()
		}

		if (runMode === 'table' || runMode === 'merged') tableCountSinceLastFill = 0
		if (runMode === 'chronicle' || runMode === 'merged') chronicleCountSinceLastFill = 0
		try {
			await refreshRuntimeWorldbook(session)
		} catch (e) {
			pushLog('error', 'worldbook', `刷新运行时世界书失败: ${e instanceof Error ? e.message : String(e)}`)
		}
		if (lastResult?.ok) {
			try {
				await session.chat.saveChat()
			} catch (e) {
				pushLog('error', 'fill', `填表后保存失败: ${e instanceof Error ? e.message : String(e)}`)
			}
		}
		progress?.done()
		return lastResult
	} catch (e) {
		if (refillSnapshot) {
			try { session.applySnapshot(refillSnapshot) } catch {}
		}
		if (isAbortError(e, progress?.abortSignal)) {
			progress?.fail('操作已终止')
			pushLog('info', 'fill', '填表被用户终止')
			return { ok: false, attempts: 0, error: 'aborted' }
		}
		const errMsg = e instanceof Error ? e.message : String(e)
		progress?.fail(refillSnapshot ? `${errMsg}（已回滚到填表前，期间手动编辑丢失）` : errMsg)
		pushLog('error', 'fill', `填表异常: ${errMsg}`)
		return { ok: false, attempts: 0, error: errMsg }
	} finally {
		fillAbort.dispose()
		fillInProgress = false
		fillRunMode = null
		fillProgressState = null
		notifyFillState()
	}
}

export async function onGenerationEnded(session: CranialNerveSession, opts?: { force?: boolean }): Promise<void> {
	const force = opts?.force === true
	const config = session.getConfig()
	const tableTrigger = config.tableFill.autoFillTrigger
	const chronicleTrigger = config.chronicleFill.autoFillTrigger
	const tableFreq = Math.max(0, config.tableFill.updateFrequency ?? 1)
	const chronicleFreq = Math.max(0, config.chronicleFill.updateFrequency ?? 1)
	const tableActive = tableTrigger === 'after-ai' && tableFreq > 0
	const chronicleActive = chronicleTrigger === 'after-ai' && chronicleFreq > 0
	const tableRegen = tableActive && config.tableFill.regenerateFill
	const chronicleRegen = chronicleActive && config.chronicleFill.regenerateFill
	pushLog('info', 'fill', `onGenerationEnded 开始 tableTrigger=${tableTrigger} chronicleTrigger=${chronicleTrigger} force=${force} tableRegen=${tableRegen} chronicleRegen=${chronicleRegen}`)

	if (!tableActive && !chronicleActive) {
		pushLog('info', 'fill', '两者均非 after-ai，不在 generation_ended 处理')
		return
	}

	const lastAiLenNow = getLastAiLength(session)
	if (!force && lastAiLenNow === lastAiLenAtStart) {
		pushLog('info', 'fill', `AI输出无新增（生成错误/中断）len=${lastAiLenNow}，跳过`)
		resetGenerationStopped()
		return
	}

	const sp = getStreamingProcessor()
	if (!force && sp && sp.isStopped && !sp.isFinished) {
		pushLog('info', 'fill', '生成错误中断（流式请求失败），跳过本轮纪要与表格更新')
		resetGenerationStopped()
		return
	}

	await Promise.resolve()
	if (lastGenerationWasStopped && !config.pending.summarizeOnManualAbort) {
		pushLog('info', 'fill', '手动中止且未开启中止触发，跳过本轮')
		resetGenerationStopped()
		return
	}
	resetGenerationStopped()

	if (!force) {
		if (tableActive) tableCountSinceLastFill++
		if (chronicleActive) chronicleCountSinceLastFill++
	}

	const minLen = Math.max(0, config.pending.minSummaryLength ?? 0)
	if (minLen > 0) {
		const chat = session.chat.getChat()
		let lastAiLen = 0
		for (let i = chat.length - 1; i >= 0; i--) {
			const m = chat[i]
			if (m && !m.is_user && !m.is_system) {
				lastAiLen = m.mes?.length ?? 0
				break
			}
		}
		if (lastAiLen < minLen) {
			pushLog('info', 'fill', `AI回复字数 ${lastAiLen} < ${minLen}，跳过本轮`)
			return
		}
	}
	const tableReady = force ? tableRegen : (tableActive && tableCountSinceLastFill >= tableFreq)
	const chronicleReady = force ? chronicleRegen : (chronicleActive && chronicleCountSinceLastFill >= chronicleFreq)

	if (tableReady && chronicleReady) {
		const template = session.getTemplate()
		if (!template || (template.tables ?? []).filter((t) => t.enabled !== false).length === 0) {
			pushLog('info', 'fill', '无启用普通表，合并退化为只生成纪要')
			tableCountSinceLastFill = 0
			await executeFill(session, { runMode: 'chronicle' })
			return
		}
		pushLog('info', 'fill', '表格更新与纪要生成同轮触发，合并运行')
		await executeFill(session, { runMode: 'merged' })
		return
	}
	if (tableReady) {
		pushLog('info', 'fill', '执行表格更新')
		await executeFill(session, { runMode: 'table' })
		return
	}
	if (chronicleReady) {
		pushLog('info', 'fill', '执行纪要生成')
		await executeFill(session, { runMode: 'chronicle' })
		return
	}
	pushLog('info', 'fill', `未达触发条件 tableReady=${tableReady} chronicleReady=${chronicleReady}，跳过`)
}

export async function onMessageSentForFill(session: CranialNerveSession, userMsgId: number): Promise<RunResult> {
	const config = session.getConfig()
	const tableActive = config.tableFill.autoFillTrigger === 'after-send'
	const chronicleActive = config.chronicleFill.autoFillTrigger === 'after-send'
	if (!tableActive && !chronicleActive) return { ok: true, attempts: 0 }

	const chat = session.chat.getChat()
	let lastAiId = -1
	for (let i = userMsgId - 1; i >= 0; i--) {
		const m = chat[i]
		if (m && !m.is_user && !m.is_system) {
			lastAiId = i
			break
		}
	}
	if (lastAiId < 0) {
		pushLog('info', 'fill', 'after-send：无上一轮 AI 回复，跳过')
		return { ok: true, attempts: 0 }
	}
	const fillCfg = tableActive ? config.tableFill : config.chronicleFill
	const sendContextDepth = fillCfg.contextDepth > 0 ? fillCfg.contextDepth : 10
	const upToLastAi = chat.slice(0, userMsgId + 1)
	const sendAiIdx: number[] = []
	for (let i = 0; i < upToLastAi.length; i++) {
		if (!upToLastAi[i]!.is_user && !upToLastAi[i]!.is_system && !isGreetingFloor(chat, upToLastAi[i]!)) sendAiIdx.push(i)
	}
	let baseLast: number | null = null
	if (tableActive && chronicleActive) {
		baseLast = detectMergedLastFilled(session)
	} else {
		baseLast = detectLastSummarizedAiFloor(session, tableActive ? 'table' : 'chronicle')
	}
	const unfilledAiIdx = baseLast == null ? sendAiIdx : sendAiIdx.filter((idx) => idx > baseLast)
	if (unfilledAiIdx.length === 0) {
		pushLog('info', 'fill', `after-send：上一轮已填，跳过 lastAiId=${lastAiId}`)
		return { ok: true, attempts: 0 }
	}
	const sendTake = Math.min(sendContextDepth, unfilledAiIdx.length)
	let messages: typeof chat
	if (sendTake === 0) {
		messages = []
	} else {
		const startAi = unfilledAiIdx[unfilledAiIdx.length - sendTake]!
		let startMsg = startAi
		if (startMsg > 0 && upToLastAi[startMsg - 1]!.is_user) startMsg = startMsg - 1
		messages = upToLastAi.slice(startMsg)
	}

	if (tableActive && chronicleActive) {
		const template = session.getTemplate()
		if (!template || (template.tables ?? []).filter((t) => t.enabled !== false).length === 0) {
			pushLog('info', 'fill', `after-send：无启用普通表，合并退化为只生成纪要 lastAiId=${lastAiId}`)
			return executeFill(session, { runMode: 'chronicle', messages, skipFloors: 0 })
		}
		pushLog('info', 'fill', `after-send：合并填本轮 lastAiId=${lastAiId} userMsgId=${userMsgId}`)
		return executeFill(session, { runMode: 'merged', messages, skipFloors: 0 })
	}
	if (tableActive) {
		pushLog('info', 'fill', `after-send：填本轮表 lastAiId=${lastAiId} userMsgId=${userMsgId}`)
		return executeFill(session, { runMode: 'table', messages, skipFloors: 0 })
	}
	pushLog('info', 'fill', `after-send：生成本轮纪要 lastAiId=${lastAiId} userMsgId=${userMsgId}`)
	return executeFill(session, { runMode: 'chronicle', messages, skipFloors: 0 })
}

export async function runManualFill(session: CranialNerveSession, opts?: ExecuteFillOptions): Promise<RunResult> {
	return executeFill(session, opts)
}

export interface ManualCatchUpOptions {
	runMode?: FillRunMode
	fillCfgSource?: 'table' | 'chronicle'
	targetTables?: string[]
	fromAiFloor?: number
	toAiFloor?: number
	batchSize?: number
	extraHint?: string
	onProgress?: FillProgressFn
	suppressProgressNotifier?: boolean
	signal?: AbortSignal
}

function reasonsForSql(runMode: FillRunMode, sql: string, targetTables: string[]): SqlBatchOperation['reason'][] {
	if (runMode === 'chronicle') {
		return ['ai_fill_chronicle']
	}
	if (runMode === 'table') {
		return ['ai_fill_table']
	}
	const reasons: SqlBatchOperation['reason'][] = []
	if (sqlMentionsTable(sql, CHRONICLE_TABLE_NAME)) {
		reasons.push('ai_fill_chronicle')
	}
	if (targetTables.some((t) => sqlMentionsTable(sql, t))) {
		reasons.push('ai_fill_table')
	}
	return reasons
}

const FILL_PROGRESS_KEY = 'CN_FILL_PROGRESS'

interface FillProgress {
	tableFloor?: number
	chronicleFloor?: number
	mergedFloor?: number
	tableFloors?: Record<string, number>
}

function readFillProgress(session: CranialNerveSession): FillProgress | null {
	const raw = session.chat.readChatMetadata(FILL_PROGRESS_KEY)
	if (!raw || typeof raw !== 'object') return null
	return raw as FillProgress
}

function updateFillProgress(session: CranialNerveSession, scene: 'table' | 'chronicle' | 'merged', floor: number): void {
	const current = readFillProgress(session)
	const key = scene === 'chronicle' ? 'chronicleFloor' : scene === 'merged' ? 'mergedFloor' : 'tableFloor'
	const prev = current?.[key]
	if (prev != null && floor <= prev) return
	session.chat.writeChatMetadata(FILL_PROGRESS_KEY, { ...(current ?? {}), [key]: floor })
	notifyDataChanged()
}

function updateTableFloorProgress(session: CranialNerveSession, tableName: string, floor: number): void {
	const current = readFillProgress(session)
	const prev = current?.tableFloors?.[tableName]
	if (prev != null && floor <= prev) return
	session.chat.writeChatMetadata(FILL_PROGRESS_KEY, {
		...(current ?? {}),
		tableFloors: { ...(current?.tableFloors ?? {}), [tableName]: floor }
	})
	notifyDataChanged()
}

export function rollbackFillProgress(session: CranialNerveSession, aboveFloor: number): void {
	try {
		const current = readFillProgress(session)
		if (!current) return
		const next: FillProgress = {}
		let changed = false
		if (current.tableFloor != null && current.tableFloor >= aboveFloor) {
			changed = true
		} else if (current.tableFloor != null) {
			next.tableFloor = current.tableFloor
		}
		if (current.chronicleFloor != null && current.chronicleFloor >= aboveFloor) {
			changed = true
		} else if (current.chronicleFloor != null) {
			next.chronicleFloor = current.chronicleFloor
		}
		if (current.mergedFloor != null && current.mergedFloor >= aboveFloor) {
			changed = true
		} else if (current.mergedFloor != null) {
			next.mergedFloor = current.mergedFloor
		}
		if (current.tableFloors) {
			const kept: Record<string, number> = {}
			for (const [name, floor] of Object.entries(current.tableFloors)) {
				if (floor >= aboveFloor) {
					changed = true
				} else {
					kept[name] = floor
				}
			}
			if (Object.keys(kept).length > 0) {
				next.tableFloors = kept
			}
		}
		if (changed) {
			session.chat.writeChatMetadata(FILL_PROGRESS_KEY, Object.keys(next).length > 0 ? next : undefined)
		}
	} catch {
		pushLog('warn', 'fill', '回退填表进度失败')
	}
}

export function detectLastSummarizedAiFloor(session: CranialNerveSession, scene: 'table' | 'chronicle' = 'table'): number | null {
	const repo = session.getSyncBridgeRepo()
	const chat = session.chat.getChat()
	const targetReason = scene === 'chronicle' ? 'ai_fill_chronicle' : 'ai_fill_table'
	let scanFloor: number | null = null
	if (repo) {
		for (let i = chat.length - 1; i >= 0; i--) {
			const msg = chat[i]
			if (!msg || msg.is_system) continue
			const frame = repo.loadFrame(i)
			if (!frame) continue
			const hasAiFill = frame.logEntries.some((entry) =>
				entry.operations.some((op) => op.kind === 'sql_batch' && op.reason === targetReason)
			) || (frame.summarizedReasons ?? []).includes(targetReason)
			if (!hasAiFill) continue
			if (!msg.is_user) {
				scanFloor = i
				break
			}
			for (let j = i - 1; j >= 0; j--) {
				const prev = chat[j]
				if (prev && !prev.is_user && !prev.is_system) {
					scanFloor = j
					break
				}
			}
			break
		}
	}
	const progress = readFillProgress(session)
	const progressFloor = scene === 'chronicle' ? progress?.chronicleFloor : progress?.tableFloor
	const metaFloor = progressFloor != null && progressFloor >= 0 && progressFloor < chat.length ? progressFloor : -1
	const floor = Math.max(scanFloor ?? -1, metaFloor)
	return floor >= 0 ? floor : null
}

export function detectLastUpdatedAiFloorForTable(session: CranialNerveSession, tableName: string): number | null {
	const progress = readFillProgress(session)
	const metaFloor = progress?.tableFloors?.[tableName]
	if (metaFloor != null && metaFloor >= 0) return metaFloor
	return detectActualUpdateFloorForTable(session, tableName)
}

export function detectActualUpdateFloorForTable(session: CranialNerveSession, tableName: string): number | null {
	const repo = session.getSyncBridgeRepo()
	if (!repo) return null
	const chat = session.chat.getChat()
	for (let i = chat.length - 1; i >= 0; i--) {
		const msg = chat[i]
		if (!msg || msg.is_user || msg.is_system) continue
		const frame = repo.loadFrame(i)
		if (!frame) continue
		const hasUpdate = frame.logEntries.some((entry) =>
			entry.operations.some((op) =>
				op.kind === 'sql_batch' && op.reason === 'ai_fill_table' &&
				(op.statements ?? []).some((sql) => sqlMentionsTable(sql, tableName))
			)
		)
		if (hasUpdate) return i
	}
	return null
}

function minOfNonNull(values: Array<number | null>): number | null {
	let min: number | null = null
	for (const v of values) {
		if (v == null) continue
		if (min == null || v < min) min = v
	}
	return min
}

export function detectMergedLastFilled(session: CranialNerveSession): number | null {
	const progress = readFillProgress(session)
	if (progress?.mergedFloor != null && progress.mergedFloor >= 0) {
		return progress.mergedFloor
	}
	return minOfNonNull([
		detectLastSummarizedAiFloor(session, 'table'),
		detectLastSummarizedAiFloor(session, 'chronicle')
	])
}

const CHRONICLE_CATCHUP_BATCH_CAP = 5

function chronicleCatchUpBatch(user: number | undefined): number | undefined {
	if (user == null) return CHRONICLE_CATCHUP_BATCH_CAP
	return Math.max(1, Math.min(user, CHRONICLE_CATCHUP_BATCH_CAP))
}

export async function runManualCatchUp(session: CranialNerveSession, opts?: ManualCatchUpOptions): Promise<RunResult> {
	const chat = session.chat.getChat()
	const aiFloors: number[] = []
	for (let i = 0; i < chat.length; i++) {
		const msg = chat[i]
		if (msg && !msg.is_user && !msg.is_system && !isGreetingFloor(chat, msg)) aiFloors.push(i)
	}
	if (aiFloors.length === 0) {
		return { ok: false, attempts: 0, error: '无 AI 楼层可追平' }
	}
	const toIdx = opts?.toAiFloor != null
		? opts.toAiFloor
		: aiFloors[aiFloors.length - 1]!
	if (opts?.runMode === 'merged') {
		const mergedLast = detectMergedLastFilled(session)
		const fromIdx = opts?.fromAiFloor != null
			? opts.fromAiFloor
			: (mergedLast != null && mergedLast >= 0 ? mergedLast + 1 : 0)
		if (fromIdx > toIdx) {
			return { ok: false, attempts: 0, error: '所选范围已追平，无需处理' }
		}
		const slice = chat.slice(fromIdx, toIdx + 1)
		return executeFill(session, {
			runMode: 'merged',
			fillCfgSource: opts?.fillCfgSource,
			targetTables: opts?.targetTables,
			messages: slice,
			batchSize: opts?.batchSize,
			extraHint: opts?.extraHint,
			onProgress: opts?.onProgress,
			suppressProgressNotifier: opts?.suppressProgressNotifier,
			signal: opts?.signal,
		})
	}
	const baseLastSummarized = detectLastSummarizedAiFloor(session, opts?.runMode === 'chronicle' ? 'chronicle' : 'table')
	const fromIdx = opts?.fromAiFloor != null
		? opts.fromAiFloor
		: (baseLastSummarized != null && baseLastSummarized >= 0
			? baseLastSummarized + 1
			: 0)
	if (fromIdx > toIdx) {
		return { ok: false, attempts: 0, error: '所选范围已追平，无需处理' }
	}
	const sliceMessages = chat.slice(fromIdx, toIdx + 1)
	return executeFill(session, {
		runMode: opts?.runMode,
		fillCfgSource: opts?.fillCfgSource,
		targetTables: opts?.targetTables,
		messages: sliceMessages,
		batchSize: opts?.runMode === 'chronicle' ? chronicleCatchUpBatch(opts?.batchSize) : opts?.batchSize,
		extraHint: opts?.extraHint,
		onProgress: opts?.onProgress,
		suppressProgressNotifier: opts?.suppressProgressNotifier,
		signal: opts?.signal,
	})
}

export async function buildWorldbookContext(session: CranialNerveSession, scanText: string): Promise<string> {
	const scanEntriesList: ScanEntry[] = []
	const charBookName = session.worldbook.getCurrentCharLorebookName()
	if (charBookName) {
		try {
			const data = await session.worldbook.loadLorebook(charBookName)
			for (const entry of Object.values(data.entries)) {
				scanEntriesList.push(worldInfoToScanEntry(entry, charBookName))
			}
		} catch (e) {
			pushLog('error', 'worldbook', `读取角色世界书失败: ${charBookName}`)
		}
	}
	try {
		const cnEntries = await getRuntimeWorldbookEntries(session)
		for (const entry of cnEntries) {
			scanEntriesList.push(worldInfoToScanEntry(entry, CN_RUNTIME_WORLD))
		}
	} catch (e) {
		pushLog('warn', 'worldbook', `读取 CN 运行时条目失败: ${e instanceof Error ? e.message : String(e)}`)
	}

	if (scanEntriesList.length === 0) {
		return ''
	}

	const ctx = getHostContext()
	const characters = ctx.characters as Record<number, { name?: string }> | undefined
	const charId = ctx.characterId
	const characterName: string = charId != null ? (characters?.[Number(charId)]?.name ?? '') : ''

	const active = scanEntries(scanEntriesList, scanText, {
		trigger: 'normal',
		characterName,
	})

	if (active.length === 0) {
		return ''
	}

	return active.map((e) => e.content).join('\n\n')
}

function worldInfoToScanEntry(entry: WorldInfoEntry, bookName: string): ScanEntry {
	return {
		uid: entry.uid,
		key: entry.key ?? [],
		keysecondary: entry.keysecondary ?? [],
		content: entry.content ?? '',
		comment: entry.comment ?? '',
		constant: entry.constant ?? false,
		selective: entry.selective ?? true,
		disable: entry.disable ?? false,
		position: entry.position ?? 0,
		depth: entry.depth ?? 4,
		order: entry.order ?? 100,
		world: bookName,
		caseSensitive: (entry as Record<string, unknown>).caseSensitive as boolean ?? false,
		matchWholeWords: (entry as Record<string, unknown>).matchWholeWords as boolean ?? false,
		selectiveLogic: (entry as Record<string, unknown>).selectiveLogic as number ?? 0,
		preventRecursion: (entry as Record<string, unknown>).prevent_recursion as boolean ?? false,
		excludeRecursion: (entry as Record<string, unknown>).exclude_recursion as boolean ?? false,
		delayUntilRecursion: (entry as Record<string, unknown>).delay_until_recursion as (number | boolean) ?? false,
		scanDepth: (entry as Record<string, unknown>).scan_depth as number ?? null,
		decorators: (entry as Record<string, unknown>).decorators as string[] ?? [],
		triggers: (entry as Record<string, unknown>).triggers as string[] ?? [],
		characterFilter: (entry as Record<string, unknown>).characterFilter as ScanEntry['characterFilter'] ?? null,
		enabled: (entry as Record<string, unknown>).enabled as boolean ?? true,
	}
}
