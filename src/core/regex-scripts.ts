const CN_REGEX_PREFIXES = ['CranialNerve - ', 'CN - ']
const CN_REGEX_MARKER = 'CN_recall_ui'

function isCnRegexScript(s: Record<string, unknown>): boolean {
	const name = s.scriptName
	if (typeof name !== 'string' || !CN_REGEX_PREFIXES.some((p) => name.startsWith(p))) {
		return false
	}
	const find = s.findRegex
	const replace = s.replaceRegex
	return (typeof find === 'string' && find.includes(CN_REGEX_MARKER))
		|| (typeof replace === 'string' && replace.includes(CN_REGEX_MARKER))
}

export function removeCNRegexScripts(regexArr: Record<string, unknown>[]): Record<string, unknown>[] {
	if (!Array.isArray(regexArr)) {
		return []
	}
	return regexArr.filter((s) => !isCnRegexScript(s))
}
