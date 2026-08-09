import type { ChronicleEntry } from '@shared/types/worldbook'
import { pushLog } from '@shared/log-buffer'

const DEFAULT_TIME_PROMPT = 'ISO 8601 格式（YYYY-MM-DDTHH:MM）'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

export function normalizeTimeString(raw: string | undefined): string | undefined {
	if (!raw) {
		return raw
	}
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return raw
	}
	const withDash = trimmed.replace(/\//g, '-')
	const m = withDash.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/)
	if (!m) {
		return withDash
	}
	const month = m[2]!.padStart(2, '0')
	const day = m[3]!.padStart(2, '0')
	const date = `${m[1]}-${month}-${day}`
	const rest = m[4] ?? ''
	if (rest.length === 0) {
		return `${date}T00:00`
	}
	let tail = rest
	if (tail[0] === ' ') {
		tail = `T${tail.slice(1)}`
	}
	if (tail[0] !== 'T') {
		return `${date}${tail}`
	}
	const tm = tail.match(/^T(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(.*)$/)
	if (!tm) {
		return `${date}${tail}`
	}
	const hh = tm[1]!.padStart(2, '0')
	const mm = tm[2]!.padStart(2, '0')
	const ss = tm[3] ? `:${tm[3].padStart(2, '0')}` : ''
	return `${date}T${hh}:${mm}${ss}${tm[4] ?? ''}`
}

export function formatDisplayTime(raw: string | undefined): string | undefined {
	if (!raw) {
		return raw
	}
	const normalized = normalizeTimeString(raw)
	if (!normalized) {
		return normalized
	}
	const m = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T(\d{1,2}):(\d{1,2}))?/)
	if (!m) {
		return normalized
	}
	const date = `${m[1]}年${Number(m[2])}月${Number(m[3])}日`
	const hh = m[4]
	const mm = m[5]
	if (hh && mm && !(hh === '00' && mm === '00')) {
		return `${date} ${Number(hh)}:${mm}`
	}
	return date
}

export type TimeCalculator = (entry: ChronicleEntry, currentTime: string) => string
export type TimePromptGetter = () => string

interface TimeRegistration {
	calculator: TimeCalculator | null
	prompt: TimePromptGetter | null
}

const registrations = new Map<string, TimeRegistration>()

function getRegistration(token: string): TimeRegistration {
	let reg = registrations.get(token)
	if (!reg) {
		reg = { calculator: null, prompt: null }
		registrations.set(token, reg)
	}
	return reg
}

export function registerTimeCalculator(token: string, fn: TimeCalculator | null): void {
	getRegistration(token).calculator = fn
}

export function registerTimePrompt(token: string, fn: TimePromptGetter | null): void {
	getRegistration(token).prompt = fn
}

export function clearTimeRegistration(token: string): void {
	registrations.delete(token)
}

export function getTimePromptDescription(token: string): string {
	const reg = registrations.get(token)
	if (reg?.prompt) {
		try {
			return reg.prompt()
		} catch {
			return DEFAULT_TIME_PROMPT
		}
	}
	return DEFAULT_TIME_PROMPT
}

export function validateTimeRegistration(token: string): void {
	const reg = registrations.get(token)
	const hasCalculator = reg?.calculator !== null && reg?.calculator !== undefined
	const hasPrompt = reg?.prompt !== null && reg?.prompt !== undefined
	if (hasCalculator !== hasPrompt) {
		pushLog('warn', 'time', 'registerTimeCalculator 和 registerTimePrompt 必须成对注册或都不注册')
	}
}

export function computeTimeDelta(token: string, entry: ChronicleEntry, currentTime: string): string {
	const reg = registrations.get(token)
	if (reg?.calculator) {
		try {
			return reg.calculator(entry, currentTime)
		} catch {
			return '时间不明'
		}
	}
	return defaultCompute(entry, currentTime)
}

export function resolveStoryNowTime(entries: ChronicleEntry[]): string | undefined {
	const candidates: { raw: string; ms: number }[] = []
	for (const entry of entries) {
		for (const raw of [entry.timeEnd, entry.timeStart]) {
			if (!raw) {
				continue
			}
			const normalized = normalizeTimeString(raw)
			if (!normalized) {
				continue
			}
			const ms = new Date(normalized).getTime()
			if (Number.isNaN(ms)) {
				continue
			}
			candidates.push({ raw: normalized, ms })
		}
	}
	candidates.sort((a, b) => b.ms - a.ms)
	while (candidates.length > 1) {
		const max = candidates[0]!
		const second = candidates[1]!
		if (max.ms - second.ms > 366 * 86400000) {
			candidates.shift()
			continue
		}
		break
	}
	return candidates[0]?.raw
}

function defaultCompute(entry: ChronicleEntry, currentTime: string): string {
	const ref = parseTime(currentTime)
	const start = parseTime(entry.timeStart)
	const end = parseTime(entry.timeEnd)
	if (!ref || (!start && !end)) {
		return '时间不明'
	}
	const target = start ?? end ?? ref
	const diffMs = ref.getTime() - target.getTime()
	if (!Number.isFinite(diffMs)) {
		return '时间不明'
	}
	if (diffMs < 0) {
		return '未来'
	}
	if (isSameDay(ref, target)) {
		if (diffMs < MINUTE_MS) {
			return '刚刚'
		}
		if (diffMs < HOUR_MS) {
			return `${Math.floor(diffMs / MINUTE_MS)}分钟前`
		}
		return `${Math.floor(diffMs / HOUR_MS)}小时前`
	}
	const dayDiff = dayDifference(ref, target)
	if (dayDiff === 1) {
		return '昨天'
	}
	if (dayDiff === 2) {
		return '前天'
	}
	if (dayDiff >= 365) {
		return `${Math.floor(dayDiff / 365)}年前`
	}
	if (dayDiff >= 30) {
		return `${Math.floor(dayDiff / 30)}月前`
	}
	return `${dayDiff}天前`
}

function parseTime(iso: string | undefined): Date | null {
	if (!iso) {
		return null
	}
	const normalized = normalizeTimeString(iso)
	const d = normalized ? new Date(normalized) : new Date(Number.NaN)
	return Number.isNaN(d.getTime()) ? null : d
}

function isSameDay(a: Date, b: Date): boolean {
	return (
		a.getFullYear() === b.getFullYear() &&
		a.getMonth() === b.getMonth() &&
		a.getDate() === b.getDate()
	)
}

function dayDifference(a: Date, b: Date): number {
	const msPerDay = 86400000
	const da = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())
	const db = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())
	return Math.round((da - db) / msPerDay)
}
