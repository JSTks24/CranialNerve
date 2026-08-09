import type { ApiGroupContext } from './types'
import type { RunResult } from '../../table/retry-loop'
import { runManualFill, runManualCatchUp, subscribeFillState, getFillState, isFillInProgress, type ExecuteFillOptions, type ManualCatchUpOptions, type FillProgressState } from '../../table/fill-orchestrator'

export function createFillApi(ctx: ApiGroupContext): Record<string, Function> {
	return {
		async triggerUpdate(): Promise<RunResult> {
			return runManualFill(ctx.getSession())
		},
		async runManualRefill(opts?: ExecuteFillOptions): Promise<RunResult> {
			return runManualFill(ctx.getSession(), { ...opts, clearBeforeFill: true, clearTables: opts?.targetTables ?? [], skipFloors: 0, suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
		},
		async runManualCatchUp(opts?: ManualCatchUpOptions): Promise<RunResult> {
			return runManualCatchUp(ctx.getSession(), { ...opts, suppressProgressNotifier: opts?.suppressProgressNotifier ?? true })
		},
		async runManualChronicleFill(opts?: ExecuteFillOptions): Promise<RunResult> {
			return ctx.getSession().runManualChronicleFill(opts)
		},
		async runManualChronicleCatchUp(opts?: ManualCatchUpOptions): Promise<RunResult> {
			return ctx.getSession().runManualChronicleCatchUp(opts)
		},
		subscribeFillState(cb: (busy: boolean, runMode: 'table' | 'chronicle' | 'merged' | null, progress: FillProgressState | null) => void): () => void {
			return subscribeFillState(cb)
		},
		getFillState(): { busy: boolean; runMode: 'table' | 'chronicle' | 'merged' | null; progress: FillProgressState | null } {
			return getFillState()
		},
		isFillInProgress(): boolean {
			return isFillInProgress()
		},
		async enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
			return ctx.getSession().getWriteQueue().enqueue(task)
		}
	}
}
