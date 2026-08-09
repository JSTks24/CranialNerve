import type { ApiGroupContext } from './types'
import type { ChronicleRecaller } from '../../chronicle'
import type { ChronicleEntry } from '@shared/types/worldbook'

export function createChronicleApi(ctx: ApiGroupContext): Record<string, Function> {
	return {
		getChronicleRecaller(): ChronicleRecaller | null {
			return ctx.getSession().getChronicleRecaller()
		},
		getChronicleEntries(): ChronicleEntry[] {
			return ctx.getSession().getChronicleEntries()
		}
	}
}
