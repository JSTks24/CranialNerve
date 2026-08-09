export interface ParsedVersion {
	major: number
	minor: number
	patch: number
	prerelease: string[]
}

export function parseVersion(raw: string): ParsedVersion | null {
	if (typeof raw !== 'string') return null
	const trimmed = raw.trim().replace(/^v/i, '')
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(trimmed)
	if (!m) return null
	const major = Number.parseInt(m[1]!, 10)
	const minor = Number.parseInt(m[2]!, 10)
	const patch = Number.parseInt(m[3]!, 10)
	if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null
	const prerelease = m[4] ? m[4].split('.') : []
	return { major, minor, patch, prerelease }
}

function comparePrerelease(a: string[], b: string[]): number {
	if (a.length === 0 && b.length === 0) return 0
	if (a.length === 0) return 1
	if (b.length === 0) return -1
	const len = Math.max(a.length, b.length)
	for (let i = 0; i < len; i++) {
		const x = a[i]
		const y = b[i]
		if (x === undefined) return -1
		if (y === undefined) return 1
		const xn = /^\d+$/.test(x)
		const yn = /^\d+$/.test(y)
		if (xn && yn) {
			const xi = Number.parseInt(x, 10)
			const yi = Number.parseInt(y, 10)
			if (xi !== yi) return xi < yi ? -1 : 1
		} else if (xn) {
			return -1
		} else if (yn) {
			return 1
		} else if (x !== y) {
			return x < y ? -1 : 1
		}
	}
	return 0
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
	const pa = parseVersion(a)
	const pb = parseVersion(b)
	if (!pa || !pb) return 0
	if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
	if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
	if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
	const pre = comparePrerelease(pa.prerelease, pb.prerelease)
	return pre < 0 ? -1 : pre > 0 ? 1 : 0
}
