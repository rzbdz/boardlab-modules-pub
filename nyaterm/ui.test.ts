/**
 * The nyaterm module's part of the page: every bridge boardd is given is a row of one section. A bridge is a lab (an
 * address, a token, the name shown in the nyaterm window); how many there are changes at runtime, so they are rows, and
 * the section is the module's, never one per bridge.
 */
import { describe, expect, it } from 'vitest'
import { ui } from './ui.ts'

const bridge = (id: string, url: string) => ({
  id, kind: 'nyaterm 串口', module: 'nyaterm', addedAs: 'nyaterm', about: '一台开着 nyaterm 的机器', hosts: [],
  fields: { url: { label: 'nyaterm 串口桥地址', placeholder: 'http://10.0.91.21:8765', required: true } },
  values: {}, enabled: true, url, username: null, hasPassword: false, jump: null, defaultJump: null, devices: null,
  verifiedAt: '2026-12-13T00:00:00Z', verifyOk: true, verifyMessage: 'nyaterm 串口桥正常', busy: null,
})

describe('the nyaterm section', () => {
  it('holds every bridge as a row of one section, and never as a section each', () => {
    const state = { boards: [], labs: [bridge('bench', 'http://10.0.91.21:57223'), bridge('lab2', 'http://10.0.91.22:57223')], modules: [] } as never
    const views = ui.views(state, {})
    expect(views.map(view => [view.id, view.slot, view.title])).toEqual([['nyaterm-labs', 'settings', 'nyaterm 串口']])
    const list = views[0]!.body.find((element: any) => element.kind === 'list') as any
    expect(list.items.map((item: any) => item.title)).toEqual(['bench', 'lab2'])
  })

  it('offers the add form, and says so when there is no bridge yet', () => {
    const views = ui.views({ boards: [], labs: [], modules: [] } as never, {})
    const text = JSON.stringify(views[0]!.body)
    expect(text).toContain('添加 nyaterm')
    expect(text).toContain('还没有配置')
  })
})
