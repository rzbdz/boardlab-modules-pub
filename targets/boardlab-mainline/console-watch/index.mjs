import { createModuleProcess } from '../../../shared/module-process.mjs'
import { requestBoardlab, readBoardLog } from '../../../shared/mainline-api.mjs'
import { createConsoleWatch } from '../../../shared/console-watch/service.mjs'

const config = (() => { try { return JSON.parse(process.env.BOARDS_MODULE_CONFIG ?? '{}') } catch { return {} } })()
const basePath = typeof config.basePath === 'string' ? config.basePath : ''
const apiOptions = { basePath }
const raiseAlert = alert => requestBoardlab('/api/modules/action', {
  ...apiOptions,
  method: 'POST',
  body: { id: 'alerts', action: 'raise', params: alert },
  headers: { 'x-boards-holder': 'mcp:console-watch' },
})
const actions = {}
const tools = {}
const app = createModuleProcess({ events: ['changed'], actions, tools, onEvent: () => watch.tick(), onConfigChanged: next => { apiOptions.basePath = typeof next.basePath === 'string' ? next.basePath : '' } })
const watch = createConsoleWatch({ state: app.state, readLog: (board, options = {}) => readBoardLog(board, { ...apiOptions, ...options }), raiseAlert })
Object.assign(actions, { list: () => watch.list(), create: params => watch.create(params), start: params => watch.start(params.id), stop: params => watch.stop(params.id) })
Object.assign(tools, { create: params => watch.create(params), list: () => watch.list(), start: params => watch.start(params.id), stop: params => watch.stop(params.id) })
void watch.resume()
