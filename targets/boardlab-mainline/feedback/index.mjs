import { createModuleProcess } from '../../../shared/module-process.mjs'
import { createFeedback } from '../../../shared/feedback/service.mjs'

const actions = {}
const tools = {}
const app = createModuleProcess({ actions, tools })
const feedback = createFeedback({ state: app.state })
Object.assign(actions, { inbox: () => feedback.inbox() })
Object.assign(tools, {
  submit: (args, call) => feedback.submit({ ...args, actor: call.caller?.holder ?? 'module' }),
  list: args => feedback.list(args),
  resolve: (args, call) => feedback.resolve(args.id, args.status, args.resolution, call.caller?.holder ?? 'module'),
})
