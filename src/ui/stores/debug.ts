import { defineStore } from 'pinia'
import { ref, computed, onBeforeUnmount, onMounted, onScopeDispose } from 'vue'
import { getAllLogs, clearLogs, subscribe, pushLog, isDebugMode, setDebugMode, LEVEL_ORDER } from '@shared/log-buffer'
import type { LogEntry, LogLevel } from '@shared/log-buffer'
import { getAllPromptTraces } from '@shared/prompt-trace'
import type { PromptTraceEntry } from '@shared/prompt-trace'
import { getSession } from '@core/session'
import { refreshRuntimeWorldbook, getRuntimeWorldbookController } from '@core/worldbook/runtime-worldbook'
import type { WorldInfoEntry } from '@shared/types/worldbook'
import { isFillInProgress } from '@core/table/fill-orchestrator'
import { EVENT_CHAT_CHANGED, EVENT_WORLDINFO_UPDATED } from '@shared/constants/events'
import { CN_DEBUG_BOOK_NAME } from '@shared/constants/worldbook'
import toast from '@ui/toast'

export type LogLevelFilter = LogLevel | 'all'

export type DebugPanel = 'logs' | 'status'

export const useDebugStore = defineStore('cn-debug', () => {
	const session = getSession()
	const logs = ref<LogEntry[]>([])
	const levelFilter = ref<LogLevelFilter>('warn')
	const tagFilter = ref('all')
	const keyword = ref('')
	const paused = ref(false)
	const autoScroll = ref(true)
	const chatActive = ref(false)
	const pendingEntries = ref<LogEntry[]>([])
	const debugMode = ref(false)
	const expandedTraceId = ref<number | null>(null)
	const activePanel = ref<DebugPanel>('logs')
	const worldbookVisible = ref(false)
	let unsubscribe: (() => void) | null = null

	const tagOptions = computed(() => {
		const tags = new Set(logs.value.map((l) => l.tag))
		return ['all', ...Array.from(tags)]
	})

	const filteredLogs = computed(() => {
		const needle = keyword.value.trim().toLowerCase()
		return logs.value.filter((entry) => {
			if (levelFilter.value !== 'all' && LEVEL_ORDER[entry.level] < LEVEL_ORDER[levelFilter.value as LogLevel]) return false
			if (tagFilter.value !== 'all' && entry.tag !== tagFilter.value) return false
			if (needle && !entry.message.toLowerCase().includes(needle)) return false
			return true
		})
	})

	const visibleLogs = computed(() => filteredLogs.value.slice().reverse())
	const filteredCount = computed(() => filteredLogs.value.length)
	const totalCount = computed(() => logs.value.length)
	const pendingCount = computed(() => pendingEntries.value.length)
	const statusLabel = computed(() => {
		if (paused.value) return pendingCount.value ? `已暂停，${pendingCount.value} 条待显示` : '已暂停'
		return '实时更新中'
	})

	const expandedTrace = computed<PromptTraceEntry | null>(() => {
		const traceId = expandedTraceId.value
		if (traceId == null) return null
		return getAllPromptTraces().find((t) => t.id === traceId) ?? null
	})

	const worldbookStatus = ref({ totalBooks: 0, runtimeEntries: 0 })
	const tableStatus = ref({ tableCount: 0, chronicleCount: 0 })
	const snapshotStatus = ref({ snapshotIndex: null as number | null, snapshotCount: 0, lastAiIndex: null as number | null, indices: [] as number[] })
	const configStatus = ref({ hasAI: false, recallEnabled: false, chronicleGenEnabled: false, autoFill: false, vectorEnabled: false })

	function recoverSnapshotAt(index: number): boolean {
		const ok = session.recoverSnapshotAt(index)
		refresh()
		if (ok) {
			pushLog('warn', 'debug', `已手动恢复到第 ${index + 1} 楼快照`)
		} else {
			pushLog('warn', 'debug', `恢复到第 ${index + 1} 楼快照失败`)
		}
		return ok
	}

	function refresh() {
		logs.value = getAllLogs()
		chatActive.value = session.isChatActive()
		const wb = session.worldbook
		const all = wb.listWorldbookNames()
		worldbookStatus.value = {
			totalBooks: all.length,
			runtimeEntries: getRuntimeWorldbookController().getEntries().length,
		}
		const tables = session.listTables()
		let chronicleCount = 0
		try {
			const chronicleRows = session.getTableRowsWithRowid('cn_chronicle')
			chronicleCount = chronicleRows[0]?.rows?.length ?? 0
		} catch {
			chronicleCount = 0
		}
		tableStatus.value = {
			tableCount: tables.filter((n) => n !== 'cn_chronicle').length,
			chronicleCount,
		}
		const diag = session.getLoadDiagnostic()
		snapshotStatus.value = {
			snapshotIndex: diag.snapshotIndex,
			snapshotCount: diag.snapshotCount,
			lastAiIndex: diag.lastAiIndex,
			indices: session.listSnapshotIndices(),
		}
		const cfg = session.getConfig()
		configStatus.value = {
			hasAI: cfg.aiPresets.length > 0 && !!cfg.activeAiPresetId,
			recallEnabled: cfg.recallEnabled,
			chronicleGenEnabled: cfg.chronicleFill.autoFillTrigger !== 'off',
			autoFill: cfg.tableFill.autoFillTrigger !== 'off',
			vectorEnabled: cfg.vectorEnabled,
		}
	}

	function setPaused(value: boolean) {
		paused.value = value
		if (!value) {
			pendingEntries.value = []
			refresh()
		}
	}

	function clearAll() {
		clearLogs()
		pendingEntries.value = []
		refresh()
	}

	function exportLogs() {
		const data = filteredLogs.value.map((e) => ({
			time: new Date(e.timestamp).toISOString(),
			level: e.level,
			tag: e.tag,
			message: e.message,
		}))
		const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
		const url = URL.createObjectURL(blob)
		const a = document.createElement('a')
		a.href = url
		a.download = `cn-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
		a.click()
		URL.revokeObjectURL(url)
	}

	async function exportDebugWorldbook(): Promise<void> {
		const entries = await getRuntimeWorldbookController().build(session)
		const entryMap: Record<string, WorldInfoEntry> = {}
		for (const e of entries) {
			entryMap[e.uid] = e
		}
		await session.worldbook.saveWorldbook(CN_DEBUG_BOOK_NAME, entryMap)
	}

	async function toggleWorldbookVisible() {
		if (worldbookVisible.value) {
			worldbookVisible.value = false
			try {
				await session.worldbook.deleteWorldbook(CN_DEBUG_BOOK_NAME)
				pushLog('info', 'debug', '已关闭世界书显形，删除临时世界书')
			} catch (e) {
				pushLog('warn', 'debug', `删除显形世界书失败: ${e instanceof Error ? e.message : String(e)}`)
			}
			return
		}
		worldbookVisible.value = true
		try {
			await exportDebugWorldbook()
			pushLog('info', 'debug', '已导出世界书显形')
			toast.info('已导出世界书到酒馆，可在世界书列表中查看')
		} catch (e) {
			worldbookVisible.value = false
			pushLog('error', 'debug', `导出世界书失败: ${e instanceof Error ? e.message : String(e)}`)
			toast.error(`导出世界书失败: ${e instanceof Error ? e.message : String(e)}`)
		}
	}

	async function forceSyncBooks() {
		try {
			const count = await refreshRuntimeWorldbook(session)
			if (worldbookVisible.value) {
				await exportDebugWorldbook()
			}
			pushLog('warn', 'debug', `已执行强制刷新运行时世界书，条目数 ${count}`)
		} catch (e) {
			pushLog('error', 'debug', `强制刷新失败: ${e instanceof Error ? e.message : String(e)}`)
		}
	}

	async function resetChatData() {
		if (isFillInProgress()) {
			toast.warning('填表/纪要生成进行中，暂不能清空')
			return
		}
		try {
			await session.resetChatData()
			pushLog('warn', 'debug', '已彻底清空当前聊天数据')
			toast.info('已彻底清空当前聊天数据，CN 已重新初始化')
			refresh()
		} catch (e) {
			pushLog('error', 'debug', `彻底清空失败: ${e instanceof Error ? e.message : String(e)}`)
			toast.error(`彻底清空失败: ${e instanceof Error ? e.message : String(e)}`)
		}
	}

	function toggleDebugMode() {
		debugMode.value = !debugMode.value
		setDebugMode(debugMode.value)
		levelFilter.value = debugMode.value ? 'debug' : 'warn'
	}

	function toggleLogExpand(traceId: number) {
		expandedTraceId.value = expandedTraceId.value === traceId ? null : traceId
	}

	async function onWorldInfoSaved() {
		try {
			await session.worldbook.refreshWorldInfoList()
		} catch {
			return
		}
		refresh()
	}

	function onChatChanged() {
		if (worldbookVisible.value) {
			worldbookVisible.value = false
			session.worldbook.deleteWorldbook(CN_DEBUG_BOOK_NAME).catch(() => undefined)
		}
		refresh()
	}

	onMounted(() => {
		debugMode.value = isDebugMode()
		levelFilter.value = debugMode.value ? 'debug' : 'warn'
		refresh()
		unsubscribe = subscribe((entry) => {
			if (paused.value) {
				pendingEntries.value = [...pendingEntries.value, entry]
				return
			}
			refresh()
		})
		session.event.on(EVENT_WORLDINFO_UPDATED, onWorldInfoSaved)
		session.event.on(EVENT_CHAT_CHANGED, onChatChanged)
	})

	onBeforeUnmount(() => {
		unsubscribe?.()
		unsubscribe = null
		session.event.off(EVENT_WORLDINFO_UPDATED, onWorldInfoSaved)
		session.event.off(EVENT_CHAT_CHANGED, onChatChanged)
	})

	onScopeDispose(() => {
		if (worldbookVisible.value) {
			worldbookVisible.value = false
			void session.worldbook.deleteWorldbook(CN_DEBUG_BOOK_NAME).catch(() => {})
		}
	})

	return {
		logs,
		chatActive,
		visibleLogs,
		levelFilter,
		tagFilter,
		tagOptions,
		keyword,
		paused,
		autoScroll,
		filteredCount,
		totalCount,
		pendingCount,
		statusLabel,
		worldbookStatus,
		tableStatus,
		snapshotStatus,
		recoverSnapshotAt,
		configStatus,
		debugMode,
		expandedTraceId,
		expandedTrace,
		activePanel,
		worldbookVisible,
		toggleWorldbookVisible,
		refresh,
		setPaused,
		clearAll,
		exportLogs,
		forceSyncBooks,
		resetChatData,
		toggleDebugMode,
		toggleLogExpand,
	}
})
