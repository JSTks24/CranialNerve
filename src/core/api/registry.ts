import { getSession } from '../session'
import type { ApiGroupContext } from './groups/types'
import { createSessionApi } from './groups/session'
import { createTableApi } from './groups/table'
import { createFillApi } from './groups/fill'
import { createChronicleApi } from './groups/chronicle'
import { createTimeApi } from './groups/time'
import { createConfigApi } from './groups/config'

let apiRef: Record<string, Function> | null = null

const ctx: ApiGroupContext = {
	getSession,
	getApi: () => apiRef ?? {}
}

const sessionApi = createSessionApi(ctx)
const tableApi = createTableApi(ctx)
const fillApi = createFillApi(ctx)
const chronicleApi = createChronicleApi(ctx)
const timeApi = createTimeApi(ctx)
const configApi = createConfigApi(ctx)
const api = Object.assign({}, sessionApi, tableApi, fillApi, chronicleApi, timeApi, configApi)
Object.assign(api, {
	session: sessionApi,
	table: tableApi,
	fill: fillApi,
	chronicle: chronicleApi,
	time: timeApi,
	config: configApi
})

apiRef = api

export function getCNApi(): Record<string, Function> {
	return api
}
