import type { CranialNerveSession } from '../session'
import { pushLog } from '@shared/log-buffer'
import { CHRONICLE_TABLE_NAME } from '@shared/constants/chronicle'
import { extractChronicleKeySeq } from './sql-executor'

const KEYMAP_META = 'CN_CHRONICLE_KEYMAP'

export interface ChronicleKeymap {
  [floorIndex: number]: number
}

export function formatChronicleKey(seq: number): string {
	return `CN${String(seq).padStart(4, '0')}`
}

export function readKeymap(session: CranialNerveSession): ChronicleKeymap {
	const raw = session.chat.readChatMetadata(KEYMAP_META)
	if (!raw || typeof raw !== 'object') return {}
	const map: ChronicleKeymap = {}
	for (const [k, v] of Object.entries(raw)) {
		const idx = Number(k)
		if (Number.isFinite(idx) && typeof v === 'number') map[idx] = v
	}
	return map
}

export function writeKeymap(session: CranialNerveSession, map: ChronicleKeymap): void {
	const keys = Object.keys(map)
	session.chat.writeChatMetadata(KEYMAP_META, keys.length > 0 ? map : undefined)
}

export function extractSeqFromFrame(session: CranialNerveSession, floorIndex: number): number | null {
	const repo = session.getSyncBridgeRepo()
	if (!repo) return null
	const frame = repo.loadFrame(floorIndex)
	if (!frame) return null
	for (const entry of frame.logEntries) {
		for (const op of entry.operations) {
			if (op.kind !== 'sql_batch' || op.reason !== 'ai_fill_chronicle') continue
			for (const sql of op.statements ?? []) {
				const seq = extractChronicleKeySeq(sql)
				if (seq != null) return seq
			}
		}
	}
	return null
}

function extractSeqFromFrameWithFallback(session: CranialNerveSession, floorIndex: number): number | null {
	const direct = extractSeqFromFrame(session, floorIndex)
	if (direct != null) return direct
	const chat = session.chat.getChat()
	const next = floorIndex + 1
	if (next < chat.length && chat[next] && chat[next].is_user && !chat[next].is_system) {
		return extractSeqFromFrame(session, next)
	}
	return null
}

export function nextSeq(map: ChronicleKeymap): number {
	let max = 0
	for (const v of Object.values(map)) {
		if (v > max) max = v
	}
	return max + 1
}

export function findGlobalMaxSeq(session: CranialNerveSession, map: ChronicleKeymap): number {
	let max = 0
	for (const v of Object.values(map)) {
		if (v > max) max = v
	}
	const repo = session.getSyncBridgeRepo()
	if (!repo) return max
	const chat = session.chat.getChat()
	for (let i = 0; i < chat.length; i++) {
		const msg = chat[i]
		if (!msg || msg.is_system) continue
		const frame = repo.loadFrame(i)
		if (!frame) continue
		for (const entry of frame.logEntries) {
			for (const op of entry.operations) {
				if (op.kind !== 'sql_batch' || op.reason !== 'ai_fill_chronicle') continue
				for (const sql of op.statements ?? []) {
					const seq = extractChronicleKeySeq(sql)
					if (seq != null && seq > max) max = seq
				}
			}
		}
		const snapTable = frame.checkpoint?.data?.tables?.find((t) => t.name === CHRONICLE_TABLE_NAME)
		if (snapTable) {
			for (const row of snapTable.rows ?? []) {
				const v = (row as Record<string, unknown>)['key']
				if (typeof v === 'string') {
					const m = /^CN(\d{4,})$/i.exec(v)
					if (m) {
						const seq = Number.parseInt(m[1]!, 10)
						if (Number.isFinite(seq) && seq > max) max = seq
					}
				}
			}
		}
	}
	return max
}

export function lookupFloorSeq(session: CranialNerveSession, floorIndex: number): number | null {
	const map = readKeymap(session)
	if (map[floorIndex] != null) return map[floorIndex]
	return extractSeqFromFrameWithFallback(session, floorIndex)
}

export function recordFloorSeq(session: CranialNerveSession, floorIndex: number, seq: number): void {
	const map = readKeymap(session)
	if (map[floorIndex] === seq) return
	map[floorIndex] = seq
	writeKeymap(session, map)
}

export function resolveFloorSeq(session: CranialNerveSession, floorIndex: number): number {
	const map = readKeymap(session)
	const existing = map[floorIndex]
	if (existing != null) return existing
	const fromFrame = extractSeqFromFrameWithFallback(session, floorIndex)
	if (fromFrame != null) {
		map[floorIndex] = fromFrame
		writeKeymap(session, map)
		return fromFrame
	}
	const next = findGlobalMaxSeq(session, map) + 1
	map[floorIndex] = next
	writeKeymap(session, map)
	return next
}

export function migrateChronicleKeymap(session: CranialNerveSession): void {
	try {
		const map = readKeymap(session)
		const chat = session.chat.getChat()
		let changed = false
		for (let i = 0; i < chat.length; i++) {
			const msg = chat[i]
			if (!msg || msg.is_user || msg.is_system) continue
			if (map[i] != null) continue
			const seq = extractSeqFromFrame(session, i)
			if (seq != null) {
				map[i] = seq
				changed = true
			}
		}
		if (changed) writeKeymap(session, map)
	} catch {
		pushLog('warn', 'fill', '迁移纪要 CN 映射失败，将按需惰性建立')
	}
}
