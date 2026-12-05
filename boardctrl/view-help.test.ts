import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ui as boardctrlUi } from './ui.ts'
import type { View } from 'boardlab/ui'

describe('the boardctrl views link their help', () => {
  it('links the existing operational help from the corresponding views', () => {
    const state = { boards: [], labs: [], modules: [] } as never
    expect(boardctrlUi.views(state, {}).map((view: View) => [view.id, view.help])).toContainEqual(['boardctrl-hosts', 'boardctrl/board-hosts'])
  })
})

describe('the pages it links are its own', () => {
  it('every help page a view names is a file this module carries', () => {
    // The distribution keeps only the pages it owns (guidance, release-source); a page about this backend lives here,
    // beside the views that open it, and boardd serves it as boardctrl/<name>.
    const state = { boards: [], labs: [], modules: [] } as never
    const named = new Set<string>()
    const walk = (value: unknown) => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return }
      if (!value || typeof value !== 'object') return
      const record = value as Record<string, unknown>
      if (typeof record.help === 'string' && record.help.startsWith('boardctrl/')) named.add(record.help.slice('boardctrl/'.length))
      for (const item of Object.values(record)) walk(item)
    }
    walk(boardctrlUi.views(state, {}))
    const files = readdirSync(join(import.meta.dirname, 'docs')).map(file => file.replace(/\.md$/, ''))
    for (const name of named) expect(existsSync(join(import.meta.dirname, 'docs', `${name}.md`)) || files.includes(name)).toBe(true)
  })
})

describe('guidance', () => {
  it('the site view carries the guidance help page', () => {
    const state = { boards: [], labs: [], modules: [] } as never
    const site = boardctrlUi.views(state, {}).find((view: View) => view.id === 'boardctrl-site')
    expect(site?.extra).toEqual({ 'boardctrl.guidanceHelp': 'guidance' })
  })
})
