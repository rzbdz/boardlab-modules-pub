export function normalizeBoard(item, detail = null) {
  const dut = detail?.result ?? detail ?? item
  const id = String(item?.id ?? dut?.id ?? '')
  if (!id) return null
  const consoleAlias = item.console ?? dut?.console?.alias ?? null
  const stage = String(dut?.stage ?? item?.stage ?? '').toLowerCase()
  const mode = stage.includes('fastboot') ? 'fastboot' : stage && !['unknown', 'offline'].includes(stage) ? 'normal' : 'unknown'
  const leaseInfo = dut?.lease && typeof dut.lease === 'object' ? dut.lease : null
  const lease = leaseInfo ? {
    id: String(leaseInfo.id ?? `${id}:${leaseInfo.holder ?? ''}:${leaseInfo.acquired ?? leaseInfo.started_at ?? ''}`), board: id,
    holder: String(leaseInfo.holder ?? ''), purpose: String(leaseInfo.purpose ?? 'boardctrl'),
    startedAt: typeof leaseInfo.acquired === 'string' ? leaseInfo.acquired : typeof leaseInfo.started_at === 'string' ? leaseInfo.started_at : new Date(0).toISOString(),
    status: 'held', endedAt: null, endReason: null,
  } : null
  return {
    name: id,
    slot: null,
    serial: typeof dut?.identity?.serial === 'string' ? dut.identity.serial : null,
    product: typeof item.board === 'string' && item.board !== 'unknown' ? item.board : null,
    baseMac: null,
    soc: typeof item.soc === 'string' ? item.soc : null,
    notes: typeof item.description === 'string' ? item.description : null,
    source: 'remote',
    mode,
    chips: consoleAlias ? [{
      board: id, die: 'die0', serialPath: `${item.host ?? dut?.host ?? 'boardctrl'}:${consoleAlias}`, baud: 115200,
      alias: consoleAlias, downloadUsbPath: typeof item.usb === 'string' && item.usb ? item.usb : null,
      usbId: null, lastSeenAt: null,
      online: typeof dut?.slot_online === 'boolean' ? dut.slot_online : typeof item?.slot_online === 'boolean' ? item.slot_online : false, gateError: null,
    }] : [],
    lease,
    waiters: [],
    lastSeenAt: null,
    lab: null,
    remote: {
      moduleId: 'boardctrl', peerId: String(item.host ?? 'boardctrl'), peerLabel: String(item.host ?? 'boardctrl'),
      remoteBoard: id, remoteSlot: Number.isInteger(dut?.slot) ? dut.slot : null, connected: true,
      canReset: Boolean(item.control), canFastboot: Boolean(item.control && item.usb),
      permissions: { consoleRead: Boolean(consoleAlias), control: Boolean(item.control), ramBoot: false, flash: false, steal: false },
    },
  }
}

export function normalizeList(envelope, details = new Map()) {
  const list = Array.isArray(envelope?.result) ? envelope.result : Array.isArray(envelope) ? envelope : []
  return list.map(item => normalizeBoard(item, details.get(item.id))).filter(Boolean)
}
