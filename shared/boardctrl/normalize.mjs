export function normalizeBoard(raw) {
  const dut = raw?.dut ?? raw
  const id = String(dut?.id ?? dut?.name ?? dut?.dut ?? '')
  if (!id) return null
  const status = String(dut?.status ?? dut?.state ?? 'offline').toLowerCase()
  return {
    name: id,
    title: String(dut?.title ?? dut?.description ?? id),
    soc: typeof dut?.soc === 'string' ? dut.soc : undefined,
    serial: typeof dut?.console?.alias === 'string' ? dut.console.alias : undefined,
    downloadUsbPath: typeof dut?.fastboot?.usb === 'string' ? dut.fastboot.usb : undefined,
    online: !['offline', 'missing', 'absent'].includes(status),
    source: 'remote',
  }
}

export function normalizeList(value) {
  const list = Array.isArray(value) ? value : value?.result ?? value?.boards ?? value?.duts ?? []
  return list.map(normalizeBoard).filter(Boolean)
}
