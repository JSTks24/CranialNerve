import toast from './toast'
import { VERSION } from '@shared/version'
import { compareVersions } from '@shared/version-compare'

let checked = false

export function shouldCheckVersion(version: string): boolean {
	return version !== '0.0.0-dev' && /\d+\.\d+\.\d+/.test(version)
}

export async function checkForUpdates(): Promise<void> {
	if (checked) return
	checked = true
	try {
		if (!shouldCheckVersion(VERSION)) {
			return
		}
		const res = await fetch('https://api.github.com/repos/JSTks24/CranialNerve/releases/latest', {
			headers: { Accept: 'application/vnd.github+json' },
		})
		if (!res.ok) return
		const data = (await res.json()) as { tag_name?: string }
		const latest = data.tag_name
		if (!latest) return
		if (compareVersions(latest, VERSION) !== 1) return
		toast.info(`检测到 CranialNerve 新版本 ${latest}（当前 v${VERSION}）。请前往酒馆扩展管理面板更新，或等待自动更新生效。`)
	} catch {
		return
	}
}
