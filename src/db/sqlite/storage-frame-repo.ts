import type { ChatGateway } from '@db/gateways/chat'
import type { StorageFrame } from '@shared/types/storage-frame'
import { FRAME_FIELD_PREFIX } from '@shared/constants/msg-fields'
import { pushLog } from '@shared/log-buffer'

export const BROKEN_FRAME_KEY_PREFIX = 'CN_BROKEN_FRAME_'

export interface FrameRepo {
	loadFrame(messageId: number): StorageFrame | null
	saveFrame(messageId: number, frame: StorageFrame): void
	removeFrame(messageId: number): void
	removeFramesFrom(messageId: number): void
	removeAllFrames(): void
	findLatestFrameMessageId(): number | null
	listFrameMessageIds(): number[]
	countFrames(): number
	findCorruptFrameIds(): number[]
	hasFrameRaw(messageId: number): boolean
	quarantineFrame(messageId: number): boolean
}

function isPlausibleV1Frame(frame: unknown): frame is StorageFrame {
	if (!frame || typeof frame !== 'object') return false
	const f = frame as { checkpoint?: unknown; logEntries?: unknown; templateId?: unknown }
	if (!Array.isArray(f.logEntries)) return false
	const cp = f.checkpoint as { kind?: unknown; data?: unknown } | undefined
	if (cp && cp.data) {
		const data = cp.data as { tables?: unknown }
		if (!Array.isArray(data.tables)) return false
		for (const t of data.tables) {
			const table = t as { name?: unknown; columns?: unknown; rows?: unknown }
			if (typeof table.name !== 'string' || !Array.isArray(table.columns) || !Array.isArray(table.rows)) {
				return false
			}
		}
	}
	return true
}

export default function createFrameRepo(chat: ChatGateway): FrameRepo {
	return {
		loadFrame(messageId) {
			if (messageId < 0 || messageId >= chat.getChat().length) return null
			const raw = chat.readMessageExtra(messageId, FRAME_FIELD_PREFIX)
			if (typeof raw !== 'string' || raw.length === 0) return null
			let frame: StorageFrame
			try {
				frame = JSON.parse(raw) as StorageFrame
			} catch {
				pushLog('warn', 'frame', `第 ${messageId + 1} 楼帧数据损坏，已跳过（原始数据保留）`)
				return null
			}
			if (!frame || typeof frame !== 'object') {
				pushLog('warn', 'frame', `第 ${messageId + 1} 楼帧数据损坏，已跳过（原始数据保留）`)
				return null
			}
			if (frame.version !== 2) {
				if (isPlausibleV1Frame(frame)) {
					return { ...frame, version: 2 }
				}
				pushLog('warn', 'frame', `第 ${messageId + 1} 楼帧版本未知（${(frame as { version?: unknown })?.version ?? '?'}），已忽略`)
				return null
			}
			return frame
		},
		saveFrame(messageId, frame) {
			if (messageId < 0 || messageId >= chat.getChat().length) return
			chat.writeMessageExtra(messageId, FRAME_FIELD_PREFIX, JSON.stringify(frame))
		},
		removeFrame(messageId) {
			const msg = chat.getChat()[messageId]
			if (msg?.extra && FRAME_FIELD_PREFIX in msg.extra) {
				delete msg.extra[FRAME_FIELD_PREFIX]
			}
		},
		removeFramesFrom(messageId) {
			const messages = chat.getChat()
			for (let i = messageId; i < messages.length; i++) {
				const extra = messages[i]?.extra
				if (extra && FRAME_FIELD_PREFIX in extra) {
					delete extra[FRAME_FIELD_PREFIX]
				}
			}
		},
		removeAllFrames() {
			const messages = chat.getChat()
			for (let i = 0; i < messages.length; i++) {
				const extra = messages[i]?.extra
				if (extra && FRAME_FIELD_PREFIX in extra) {
					delete extra[FRAME_FIELD_PREFIX]
				}
			}
		},
		findLatestFrameMessageId() {
			const messages = chat.getChat()
			for (let i = messages.length - 1; i >= 0; i--) {
				const extra = messages[i]?.extra
				if (extra && typeof extra[FRAME_FIELD_PREFIX] === 'string') {
					return i
				}
			}
			return null
		},
		listFrameMessageIds() {
			const messages = chat.getChat()
			const out: number[] = []
			for (let i = messages.length - 1; i >= 0; i--) {
				const extra = messages[i]?.extra
				if (extra && typeof extra[FRAME_FIELD_PREFIX] === 'string') {
					out.push(i)
				}
			}
			return out
		},
		countFrames() {
			return this.listFrameMessageIds().length
		},
		findCorruptFrameIds() {
			const messages = chat.getChat()
			const out: number[] = []
			for (let i = 0; i < messages.length; i++) {
				const extra = messages[i]?.extra
				if (!extra || typeof extra !== 'object') continue
				for (const key of Object.keys(extra)) {
					if (!key.startsWith(FRAME_FIELD_PREFIX)) continue
					const raw = extra[key]
					if (typeof raw !== 'string' || raw.length === 0) continue
					try {
						JSON.parse(raw)
					} catch {
						out.push(i)
						break
					}
				}
			}
			return out
		},
		hasFrameRaw(messageId) {
			if (messageId < 0 || messageId >= chat.getChat().length) return false
			const raw = chat.readMessageExtra(messageId, FRAME_FIELD_PREFIX)
			return typeof raw === 'string' && raw.length > 0
		},
		quarantineFrame(messageId) {
			if (messageId < 0 || messageId >= chat.getChat().length) return false
			const msg = chat.getChat()[messageId]
			const raw = msg?.extra?.[FRAME_FIELD_PREFIX]
			if (typeof raw !== 'string' || raw.length === 0) return false
			if (!msg!.extra) msg!.extra = {}
			msg!.extra[BROKEN_FRAME_KEY_PREFIX + messageId] = raw
			delete msg!.extra[FRAME_FIELD_PREFIX]
			return true
		}
	}
}
