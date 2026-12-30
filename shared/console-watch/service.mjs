export function compilePattern(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error('a console pattern is required')
  const insensitive = text.endsWith(' i')
  const raw = insensitive ? text.slice(0, -2).trim() : text
  const literal = raw.startsWith('str:')
  const source = raw.startsWith('re:') ? raw.slice(3) : literal ? raw.slice(4) : raw
  if (!source) throw new Error('console pattern is empty')
  let regex
  try { regex = new RegExp(literal ? source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : source, insensitive ? 'i' : '') }
  catch (error) { throw new Error(`invalid console pattern: ${error.message}`) }
  return { source: text, regex }
}

export function createConsoleWatch({ state, readLog, raiseAlert, now = () => Date.now() }) {
  let timer = null
  let ticking = false
  const getIndex = async () => {
    const result = await state.get('console-watch:index')
    return Array.isArray(result.value) ? result.value : []
  }
  const list = async () => {
    const ids = await getIndex()
    const rows = await Promise.all(ids.map(id => state.get(`console-watch:${id}`)))
    return rows.filter(row => row.present && row.value).map(row => row.value)
  }
  const save = watcher => state.put(`console-watch:${watcher.id}`, watcher)
  const create = async input => {
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new Error('watcher id is invalid')
    const ids = await getIndex()
    if (ids.includes(id)) throw new Error(`watcher already exists: ${id}`)
    const boards = input.boards === '*' ? '*' : Array.isArray(input.boards) ? [...new Set(input.boards.filter(board => typeof board === 'string' && board.trim()).map(board => board.trim()))] : []
    if (boards !== '*' && !boards.length) throw new Error('watcher needs one or more boards')
    const patterns = (Array.isArray(input.patterns) ? input.patterns : [input.pattern]).filter(Boolean).map(compilePattern).map(pattern => pattern.source)
    const watcher = { id, title: typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 160) : id,
      boards, patterns, mode: input.mode === 'absent' ? 'absent' : 'line', silentMs: Math.max(1000, Math.min(24 * 60 * 60 * 1000, Number(input.silentMs) || 600_000)),
      running: false, startedAt: null, lastLines: {}, lastSeenAt: {}, lastFiredAt: {}, fired: [] }
    await save(watcher)
    await state.put('console-watch:index', [...ids.slice(-31), id])
    return watcher
  }
  const get = async id => {
    const result = await state.get(`console-watch:${id}`)
    if (!result.present || !result.value) throw new Error(`watcher not found: ${id}`)
    return result.value
  }
  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      for (const watcher of await list()) {
        if (!watcher.running) continue
        for (const board of watcher.boards === '*' ? await readLog(null, { listBoards: true }) : watcher.boards) {
          const lines = await readLog(board, { lines: 200 })
          const previous = watcher.lastLines[board]
          let start = previous ? lines.lastIndexOf(previous) + 1 : lines.length
          if (previous && !lines.includes(previous)) start = lines.length
          const fresh = lines.slice(start)
          watcher.lastLines[board] = lines.at(-1) ?? previous ?? null
          if (fresh.length) watcher.lastSeenAt[board] = now()
          if (watcher.mode === 'line') {
            for (const line of fresh) {
              const pattern = watcher.patterns.map(compilePattern).find(item => item.regex.test(line))
              if (!pattern || (watcher.lastFiredAt[board] !== undefined && now() - watcher.lastFiredAt[board] < 5000)) continue
              const fired = { at: new Date(now()).toISOString(), board, pattern: pattern.source, line: line.slice(0, 500) }
              watcher.lastFiredAt[board] = now()
              watcher.fired = [...watcher.fired.slice(-49), fired]
              await save(watcher)
              await raiseAlert({ topic: 'aging', title: `${watcher.title}: ${board}`, body: fired.line, board, tags: [watcher.id, `watcher:${watcher.id}`], actor: 'console-watch' })
            }
          } else {
            const lastSeen = watcher.lastSeenAt[board] ?? Date.parse(watcher.startedAt ?? '')
            if (lastSeen && now() - lastSeen >= watcher.silentMs && (watcher.lastFiredAt[board] === undefined || now() - watcher.lastFiredAt[board] >= 60_000)) {
              const fired = { at: new Date(now()).toISOString(), board, pattern: watcher.patterns[0], line: `No console output for ${Math.round((now() - lastSeen) / 1000)} seconds` }
              watcher.lastFiredAt[board] = now()
              watcher.fired = [...watcher.fired.slice(-49), fired]
              await save(watcher)
              await raiseAlert({ topic: 'aging', title: `${watcher.title}: ${board}`, body: fired.line, board, tags: [watcher.id, `watcher:${watcher.id}`], actor: 'console-watch' })
            }
          }
        }
        await save(watcher)
      }
    } finally { ticking = false }
  }
  const start = async id => {
    const watcher = await get(id)
    watcher.running = true
    watcher.startedAt = new Date(now()).toISOString()
    await save(watcher)
    await tick()
    if (!timer) timer = setInterval(() => { void tick().catch(() => {}) }, 2000)
    timer.unref?.()
    return watcher
  }
  const stop = async id => {
    const watcher = await get(id)
    watcher.running = false
    await save(watcher)
    if (!(await list()).some(item => item.running) && timer) { clearInterval(timer); timer = null }
    return watcher
  }
  const remove = async id => {
    const watcher = await get(id)
    const ids = await getIndex()
    await state.delete(`console-watch:${id}`)
    await state.put('console-watch:index', ids.filter(item => item !== id))
    if (!(await list()).some(item => item.running) && timer) { clearInterval(timer); timer = null }
    return watcher
  }
  const resume = async () => {
    if ((await list()).some(item => item.running) && !timer) {
      timer = setInterval(() => { void tick().catch(() => {}) }, 2000)
      timer.unref?.()
      await tick()
    }
  }
  const onEvent = event => event?.type === 'changed' ? tick() : Promise.resolve()
  return { create, get, list, onEvent, remove, resume, start, stop, tick }
}
