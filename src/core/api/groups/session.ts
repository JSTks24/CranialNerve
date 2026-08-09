import type { ApiGroupContext } from './types'
import type { CardTemplate } from '@shared/types/card'
import type { TableCheckpointFileV1 } from '@shared/types/checkpoint-file'

export function createSessionApi(ctx: ApiGroupContext): Record<string, Function> {
	return {
		initGameSession(template: CardTemplate): void {
			ctx.getSession().initGameSession(template)
		},
		initGameSessionFromCard(): CardTemplate | null {
			return ctx.getSession().initGameSessionFromCard()
		},
		readTemplateFromCard(): CardTemplate | null {
			return ctx.getSession().getCardTemplate()
		},
		exportSnapshot(): TableCheckpointFileV1 {
			return ctx.getSession().exportSnapshot()
		},
		async importSnapshot(file: TableCheckpointFileV1): Promise<{ ok: boolean; error?: string }> {
			return ctx.getSession().importSnapshot(file)
		},
		listSnapshotIndices(): number[] {
			return ctx.getSession().listSnapshotIndices()
		}
	}
}
