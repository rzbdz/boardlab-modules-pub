/**
 * The nyaterm module's part of the page: in settings, one section for every nyaterm bridge boardd is given. A bridge is
 * one lab (an address and a token, and the name that shows in the nyaterm window), so they are rows of this module's
 * section — add one, fill it in, or take it away — and never a settings section each: how many bridges there are
 * changes at runtime.
 */
import { labsView, type ModuleUi, type View } from 'boardlab/ui'

export const ui: ModuleUi = {
  module: 'nyaterm',
  views(state): View[] {
    return [labsView(state, {
      module: 'nyaterm', title: 'nyaterm 串口', help: 'nyaterm', order: 30,
      summary: '开着 nyaterm 的机器：把它的串口共享出来，板子按串口登记。',
      intro: '一台开着 nyaterm 的机器就是一条串口桥：填它的共享地址和令牌，它的串口随后按串口登记成板子（在「发现板子」里）。',
      add: { label: '添加 nyaterm' },
    })]
  },
}
