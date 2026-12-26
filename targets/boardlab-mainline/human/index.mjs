import { createModuleProcess } from '../../../shared/module-process.mjs'
import { createHuman } from '../../../shared/human/service.mjs'

const actions = {}
const tools = {}
let latestRequest = null
const app = createModuleProcess({ actions, tools, onRequestChanged: request => { latestRequest = request } })
const human = createHuman({ requests: app.humanRequest })
Object.assign(actions, { ask: params => human.ask(params), read: params => latestRequest?.id === params.id ? latestRequest : human.read(params.id), cancel: params => human.cancel(params.id) })
Object.assign(tools, actions)
