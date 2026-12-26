export function createHuman({ requests }) {
  const ask = async input => {
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 160) : ''
    const body = typeof input.body === 'string' ? input.body.trim().slice(0, 8192) : ''
    if (!title) throw new Error('human request title is required')
    if (!body) throw new Error('human request instructions are required')
    return requests.create({
      prompt: `${title}\n\n${body}`,
      choices: ['done', 'blocked'],
      ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
    })
  }
  const read = id => requests.read(id)
  const cancel = id => requests.cancel(id)
  return { ask, cancel, read }
}
