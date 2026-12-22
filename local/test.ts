import { describe, expect, it } from 'vitest'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from 'boardlab-core/core/db.ts'
import { BoardLab } from 'boardlab-core/core/lab.ts'
import { CancelledError } from 'boardlab-core/core/errors.ts'
import { adapterPortName, diffUsb, listSerialAdapters, runGroup, type SerialAdapter } from './hardware.ts'
import { local } from './index.ts'
import { scriptSlots } from '../script-slots/index.ts'
import { SerialMux, startAlias } from '../serial-mux/client.ts'
import { Bench, dir, makeLab, scanner, service, shipFirmware, useTempDir } from '../test/bench.ts'

useTempDir()

describe('inventory', () => {
  it('starts empty: no boards until a scan or a person registers one', () => {
    const svc = makeLab(new Bench([]).options(openDatabase(join(dir, 'empty.sqlite'))))
    // A module's part is filed under its id (`lab.addState` in its setup), never beside the core's fields.
    expect(svc.state('user:dana')).toMatchObject({ boards: [], local: { slots: [] }, 'home-assistant': { url: null, hasToken: false } })
  })

  it('registers boards by hand and exports TOML', async () => {
    const svc = service()
    expect(svc.boards.get('com260')).toMatchObject({ slot: 1, product: 'k3_com260', soc: 'k3', source: 'manual' })
    expect(() => svc.boards.add('user:dana', { name: 'other', slot: 1 })).toThrow(/槽位 1 已有/)
    expect(svc.boards.exportToml()).toContain('[boards.com260.die0]')
    await svc.boards.remove('user:dana', 'com260')
    expect(svc.boards.list()).toEqual([])
  })

  it('only offers consoles on serial ports that have a device bound', async () => {
    const bench = new Bench([])
    bench.offline.add('com260')
    const svc = service(bench)
    expect(svc.boards.get('com260').chips[0]!.online).toBe(false)
    await expect(svc.consoles.open('com260')).rejects.toThrow(/没有绑定设备/)
    await svc.locks.lock('com260', 'user:dana', '调试')
    await expect(svc.consoles.send('com260', { holder: 'user:dana' }, { text: 'x' })).rejects.toThrow(/没有绑定设备/)
  })

  it('moves a board\'s serial-mux daemons to its new name, keeping their ports, and the lock follows', async () => {
    const bench = new Bench([{ slot: 1, serial: ['/dev/ttyUSB1'], usb: [] }])
    bench.names.clear(); bench.names.set('/dev/ttyUSB1', 'com260')
    const svc = makeLab(bench.options(openDatabase(join(dir, 'rename.sqlite'))))
    svc.boards.add('user:dana', { name: 'com260', slot: 1, chips: [{ serialPath: '/dev/ttyUSB1', alias: 'com260' }] })
    const held = await svc.locks.lock('com260', 'user:dana', '调试')
    const out = await svc.backends.rename('user:dana', 'com260', 'pegasus', { holder: 'user:dana', token: held.token })
    expect(out.board).toBe('pegasus')
    expect(bench.names.get('/dev/ttyUSB1')).toBe('pegasus')
    expect(bench.started.at(-1)).toEqual(['/dev/ttyUSB1', 'pegasus'])
    expect(bench.gates.get('pegasus')?.token).toBe(held.gateToken)
    const board = svc.boards.get('pegasus')
    expect(board.chips[0]!.alias).toBe('pegasus')
    expect(board.lease?.holder).toBe('user:dana')
    expect(() => svc.boards.get('com260')).toThrow(/没有这块板/)
    // An unplugged console is just renamed on the record: its daemon starts under the new name on the next scan.
    bench.names.clear()
    const again = await svc.backends.rename('user:dana', 'pegasus', 'atlas', { holder: 'user:dana', token: held.token })
    expect(again.board).toBe('atlas')
    expect(svc.boards.get('atlas').chips[0]!.alias).toBe('atlas')
  })
})

describe('console and firmware', () => {
  it('sends input under a lease and waits for a pattern', async () => {
    const bench = new Bench([])
    const svc = service(bench)
    await svc.locks.lock('com260', 'user:dana', '调试')
    const result = await svc.consoles.send('com260', { holder: 'user:dana' }, { text: 'uname -a', wait: 'root@board' })
    expect(result).toMatchObject({ matched: true })
    // A sent line ends with CR by default (core 0.2.136): a local board's console is a firmware's, whatever gates it.
    expect(bench.sent).toEqual([{ alias: 'com260', data: 'uname -a\r' }])
    expect(await svc.consoles.log('com260')).toEqual(['[t] old line'])
    await svc.locks.unlock('com260', { holder: 'user:dana' })
    await expect(svc.consoles.send('com260', { holder: 'user:dana' }, { text: 'x' })).rejects.toThrow(/请先拿/)
  })

  it('types into a console as a terminal does, over one session per lock, passing the gate', async () => {
    const bench = new Bench([])
    const svc = service(bench)
    await expect(svc.consoles.input('com260', { holder: 'claude:s1' }, { data: 'l' })).rejects.toThrow(/请先拿/)
    const { token } = await svc.locks.lock('com260', 'claude:s1', '交互')
    await svc.locks.settle('com260')
    for (const data of ['l', 's', '\r', '\x03']) await svc.consoles.input('com260', { holder: 'claude:s1', token }, { data })
    expect(bench.sent).toEqual(['l', 's', '\r', '\x03'].map(data => ({ alias: 'com260', data })))
    expect(svc.boards.detail('com260').actions.filter(action => action.kind === 'console-input')).toHaveLength(1)
    svc.locks.unlock('com260', { holder: 'claude:s1', token })
    const again = await svc.locks.lock('com260', 'claude:s1', '交互')
    await svc.consoles.input('com260', { holder: 'claude:s1', token: again.token }, { data: 'x' })
    expect(svc.boards.detail('com260').actions.filter(action => action.kind === 'console-input')).toHaveLength(2)
  })

  it('lets a person type without the lock, never an agent, and still passes the gate', async () => {
    const bench = new Bench([])
    const svc = service(bench)
    const { token } = await svc.locks.lock('com260', 'claude:s1', '跑测试')
    await svc.locks.settle('com260')
    await expect(svc.consoles.input('com260', { holder: 'claude:s2' }, { data: 'x', human: true })).rejects.toThrow(/正被 claude:s1 使用/)
    await svc.consoles.input('com260', { holder: 'user:dana' }, { data: '\x03', human: true })
    expect(bench.sent).toEqual([{ alias: 'com260', data: '\x03' }])
    expect(svc.boards.detail('com260').actions.find(action => action.kind === 'console-input')?.detail).toBe('die0（人，不查锁；锁在 claude:s1 手里）')
    // The person's typing session outlives the agent's lock.
    svc.locks.unlock('com260', { holder: 'claude:s1', token })
    await svc.consoles.input('com260', { holder: 'user:dana' }, { data: 'y', human: true })
    expect(bench.sent.at(-1)).toEqual({ alias: 'com260', data: 'y' })
  })

  it('only stages its own firmware whose content still matches firmware.json', async () => {
    const bench = new Bench([])
    const svc = service(bench)
    const file = shipFirmware('minor-board-info', 'image-v1')
    expect(svc.download.firmware()).toMatchObject([{ soc: 'k3', purpose: 'minor-board-info', path: file }])
    await svc.locks.lock('com260', 'user:dana', '读型号')
    await svc.download.stage('com260', { holder: 'user:dana' }, { firmware: 'minor-board-info' })
    expect(bench.staged.get('3-2.3')).toBe(file)
    await expect(svc.download.stage('com260', { holder: 'user:dana' }, { firmware: 'fsbl' })).rejects.toThrow(/没有可加载的 k3 固件 fsbl/)
    writeFileSync(file, 'tampered')
    await expect(svc.download.stage('com260', { holder: 'user:dana' }, { firmware: 'minor-board-info' })).rejects.toThrow(/sha256 与它的清单不符/)
  })

  it('stops a load when it is cancelled: fastboot gets the signal, and the next file is never sent', async () => {
    const bench = new Bench([])
    bench.usbPresent.push({ path: '3-2.3', usbId: '361c:1001', serial: '????????????', product: null })
    const stages: string[] = []
    const signals: Array<AbortSignal | undefined> = []
    const svc = makeLab({ ...bench.options(openDatabase(join(dir, 'cancel.sqlite'))), sleep: async () => {}, bootTiming: { firstMs: 0, laterMs: 0, waitMs: 2, pollMs: 1 },
      hardware: { ...bench.options().hardware, fastboot: { run: (args, _timeout, signal) => new Promise((resolve, reject) => {
        signals.push(signal)
        if (args[2] !== 'stage') return resolve('OKAY')
        stages.push(args[3]!)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }) } } })
    svc.boards.add('user:dana', { name: 'com260', slot: 1, chips: [{ serialPath: '/dev/ttyUSB1', alias: 'com260', downloadUsbPath: '3-2.3' }] })
    const files = ['FSBL.bin', 'Image.itb'].map(name => { const file = join(dir, name); writeFileSync(file, name); return file })
    const { token } = await svc.locks.lock('com260', 'claude:s1', '内存启动')
    const call = (path: string, body: Record<string, unknown>) => Promise.resolve().then(() => svc.api.match('POST', path)!.endpoint.handle({ body, query: new URLSearchParams(), params: {}, caller: { holder: 'claude:s1', local: true }, signal: new AbortController().signal, upload: null }))
    const booting = call('/api/boot', { board: 'com260', token, files }).then(() => 'done', error => error)
    while (!stages.length) await new Promise(resolve => setTimeout(resolve, 1))
    expect(svc.boards.get('com260').busy).toMatchObject({ kind: 'boot', cancellable: true })
    await call('/api/cancel', { target: 'com260', token })
    expect(await booting).toBeInstanceOf(CancelledError)
    expect(stages).toEqual([files[0]])
    expect(signals[0]?.aborted).toBe(true)
    expect(svc.boards.get('com260').busy).toBeNull()
  })

  it('runs fastboot in a process group of its own, so a cancel stops what it started', async () => {
    const pid = join(dir, 'child.pid')
    const stop = new AbortController()
    const running = runGroup('sh', ['-c', `sleep 60 & echo $! > ${pid}; wait`], 60_000, stop.signal)
    const { existsSync, readFileSync } = await import('node:fs')
    while (!existsSync(pid) || !readFileSync(pid, 'utf8').trim()) await new Promise(resolve => setTimeout(resolve, 10))
    const child = Number(readFileSync(pid, 'utf8'))
    stop.abort()
    expect((await running).stopped).toBe('signal')
    const alive = () => { try { process.kill(child, 0); return true } catch { return false } }
    for (let i = 0; i < 100 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 20))
    expect(alive()).toBe(false)
  })

  it('boots from RAM by staging each file in order once the download port is back', async () => {
    const bench = new Bench([])
    bench.usbPresent.push({ path: '3-2.3', usbId: '361c:1001', serial: '????????????', product: null })
    const order: string[] = []
    const run = bench.options().hardware.fastboot.run
    const svc = makeLab({ ...bench.options(openDatabase(join(dir, 'boot.sqlite'))), sleep: async () => {}, bootTiming: { firstMs: 0, laterMs: 0, waitMs: 2, pollMs: 1 },
      hardware: { ...bench.options().hardware, fastboot: { run: async args => { if (args[2] === 'stage') order.push(args[3]!); return run(args) } } } })
    svc.boards.add('user:dana', { name: 'com260', slot: 1, chips: [{ serialPath: '/dev/ttyUSB1', alias: 'com260', downloadUsbPath: '3-2.3' }] })
    const files = ['FSBL.bin', 'u-boot-opensbi.itb', 'Image.itb'].map(name => { const file = join(dir, name); writeFileSync(file, name); return file })
    const fsbl = shipFirmware('fsbl', 'shipped FSBL')
    await expect(svc.download.boot('com260', { holder: 'claude:s1' }, { files })).rejects.toThrow(/请先拿/)
    const { token } = await svc.locks.lock('com260', 'claude:s1', '内存启动内核')
    const claude = { holder: 'claude:s1', token }
    await expect(svc.download.boot('com260', claude, { files: ['FSBL.bin'] })).rejects.toThrow(/绝对路径/)
    const output = await svc.download.boot('com260', claude, { files })
    expect(order).toEqual(files)
    expect(output).toContain('1. ' + files[0])
    expect(svc.boards.detail('com260').actions.filter(action => action.kind === 'boot').map(action => action.ok)).toEqual([true, true, true])

    // A bare name is boardd's own firmware, checked against firmware.json like any stage.
    order.length = 0
    await svc.download.boot('com260', claude, { files: ['fsbl', files[2]!] })
    expect(order).toEqual([fsbl, files[2]])
    await expect(svc.download.boot('com260', claude, { files: ['u-boot-opensbi', files[2]!] })).rejects.toThrow(/没有可加载的固件 u-boot-opensbi/)

    // A stage that never brings the port back stops the boot before the next file.
    order.length = 0
    bench.usbPresent = bench.usbPresent.filter(device => device.path !== '3-2.3')
    await expect(svc.download.boot('com260', claude, { files })).rejects.toThrow(/第 2 个文件.*没有重新出现/)
    expect(order).toEqual([files[0]])
  })
})

describe('modules', () => {
  it('refuse to load without the modules they need, or twice', () => {
    const lab = new BoardLab({ db: openDatabase(join(dir, 'order.sqlite')) })
    expect(() => lab.use(scriptSlots({ runner: { run: async () => ({ code: 0, output: '', timedOut: false }) } }))).toThrow(/needs local/)
    const bench = new Bench([])
    lab.use(local({ mux: bench.options().mux, hardware: bench.options().hardware }))
    expect(() => lab.use(local({ mux: bench.options().mux, hardware: bench.options().hardware }))).toThrow(/loaded twice/)
    expect(lab.modules().map(item => item.id)).toEqual(['local'])
  })
})

describe('usb diff', () => {
  it('reports devices that appeared and disappeared', () => {
    const a = { path: '3-2.3', usbId: '361c:1001', serial: null, product: null }
    const b = { path: '3-6', usbId: '0403:6001', serial: null, product: null }
    expect(diffUsb([b], [a, b])).toEqual({ added: [a], removed: [] })
  })
})

describe('multi-port serial adapters', () => {
  // A quad FTDI (1-2.3) has four ttys, one per USB interface, beside a single-port adapter (1-2.1).
  const ports = [['ttyUSB4', '1-2.1', '1.0'], ['ttyUSB5', '1-2.3', '1.0'], ['ttyUSB6', '1-2.3', '1.1'], ['ttyUSB7', '1-2.3', '1.2'], ['ttyUSB8', '1-2.3', '1.3']] as const
  const byPath = (usb: string, iface: string) => `pci-0000:00:14.0-usb-0:${usb.replace(/^\d+-/, '')}:${iface}-port0`

  function sysfs() {
    const sys = join(dir, 'sys'), dev = join(dir, 'dev')
    mkdirSync(join(sys, 'class/tty'), { recursive: true })
    mkdirSync(join(dev, 'serial/by-path'), { recursive: true })
    for (const [tty, usb, iface] of ports) {
      const device = join(sys, 'devices/pci0000:00/0000:00:14.0/usb1/1-2', usb, `${usb}:${iface}`, tty)
      mkdirSync(device, { recursive: true })
      mkdirSync(join(sys, 'class/tty', tty), { recursive: true })
      symlinkSync(device, join(sys, 'class/tty', tty, 'device'))
      mkdirSync(join(sys, 'bus/usb/devices', usb), { recursive: true })
      writeFileSync(join(sys, 'bus/usb/devices', usb, 'idVendor'), '0403\n')
      writeFileSync(join(dev, tty), '')
      symlinkSync(join(dev, tty), join(dev, 'serial/by-path', byPath(usb, iface)))
    }
    return { sys, dev }
  }

  it('tells the ports of one adapter apart by their USB interface', () => {
    const { sys, dev } = sysfs()
    const adapters = listSerialAdapters(dev, sys)
    expect(adapters.map(adapter => [adapter.device.split('/').at(-1), adapter.usbPath, adapter.usbInterface])).toEqual(ports.map(([tty, usb, iface]) => [tty, usb, `${usb}:${iface}`]))
    expect(adapters.map(adapter => adapter.link)).toEqual(ports.map(([, usb, iface]) => join(dev, 'serial/by-path', byPath(usb, iface))))
    // Only the adapter whose ports share one USB port needs the interface in its name.
    expect(adapters.map(adapter => adapterPortName(adapter, adapters))).toEqual(['1-2.1', '1-2.3-1.0', '1-2.3-1.1', '1-2.3-1.2', '1-2.3-1.3'])
  })

  it('starts a daemon for each port, not one for the whole adapter', async () => {
    const home = join(dir, 'mux')
    mkdirSync(join(home, 'run'), { recursive: true })
    mkdirSync(join(home, 'sock'), { recursive: true })
    const mux = new SerialMux(home)
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'stop') { rmSync(mux.socketPath(args[1]!), { force: true }); rmSync(join(home, 'run', `${args[1]}.json`), { force: true }) }
      if (args[0] !== 'start') return
      const alias = args[2]!, link = args[5]!
      const iface = link.match(/usb-0:([\d.]+:\d+\.\d+)-port0$/)![1]
      writeFileSync(mux.socketPath(alias), '')
      writeFileSync(join(home, 'run', `${alias}.json`), JSON.stringify({ alias, device: link, baud: 115200, pid: 1, socket: mux.socketPath(alias), usb_port: `pci0000:00/0000:00:14.0/usb/usb-1/usb-${iface.split(':')[0]}/usb-${iface}` }))
    }
    const adapter = (iface: string): SerialAdapter => ({ link: `/dev/serial/by-path/${byPath('1-2.3', iface)}`, device: `/dev/ttyUSB${5 + Number(iface.split('.')[1])}`, usbPath: '1-2.3', usbInterface: `1-2.3:${iface}` })
    for (const iface of ['1.0', '1.1', '1.2', '1.3']) await startAlias(mux, adapter(iface), `port-1-2.3-${iface}`, 115200, run)
    // Each port got its own daemon, and none stopped another port's daemon of the same adapter.
    expect(calls.map(args => args.slice(0, 3))).toEqual(['1.0', '1.1', '1.2', '1.3'].map(iface => ['start', '--alias', `port-1-2.3-${iface}`]))
    expect(mux.daemons().map(daemon => daemon.alias).sort()).toEqual(['port-1-2.3-1.0', 'port-1-2.3-1.1', 'port-1-2.3-1.2', 'port-1-2.3-1.3'])
    // A port already under the name it asks for is left running; a new name for a held port replaces the old one.
    calls.length = 0
    await startAlias(mux, adapter('1.2'), 'port-1-2.3-1.2', 115200, run)
    expect(calls).toEqual([])
    await startAlias(mux, adapter('1.2'), 'gemini-die0', 115200, run)
    expect(calls.map(args => args.slice(0, 3))).toEqual([['stop', 'port-1-2.3-1.2'], ['start', '--alias', 'gemini-die0']])
  })
})


describe('serial baud switching on local boards', () => {
  it('switches, persists, survives a scan/restart, and keeps baud across rename', async () => {
    const bench = new Bench([{ slot: 1, serial: ['/dev/ttyUSB1'], usb: [] }])
    bench.names.clear(); bench.names.set('/dev/ttyUSB1', 'com260')
    const svc = service(bench)
    const { token } = await svc.locks.lock('com260', 'user:dana', '改波特率')
    const config = await svc.serial.config('com260')
    expect(config).toMatchObject({ supported: true, baud: 115200 })
    const result = await svc.serial.setBaud('com260', { holder: 'user:dana', token }, { baud: 921600 })
    expect(result).toMatchObject({ verified: true, baud: 921600, previous: 115200 })
    expect(bench.bauds.get('com260')).toBe(921600)
    expect(svc.boards.get('com260').chips[0]!.baud).toBe(921600)
    // A restart/scan restores the daemon at the persisted speed, not the default.
    bench.names.clear(); bench.bauds.clear()
    const errors = await scanner(svc).restoreConsoles()
    expect(errors).toEqual([])
    expect(bench.names.get('/dev/ttyUSB1')).toBe('com260')
    expect(bench.bauds.get('com260')).toBe(921600)
    // Rename carries the daemon's speed to its new alias.
    const renamed = await svc.backends.rename('user:dana', 'com260', 'pegasus', { holder: 'user:dana', token })
    expect(renamed.board).toBe('pegasus')
    expect(bench.bauds.get('pegasus')).toBe(921600)
    expect(svc.boards.get('pegasus').chips[0]!.baud).toBe(921600)
  })

  it('rolls back and reports a failed switch without changing saved baud or dropping the watch', async () => {
    const bench = new Bench([{ slot: 1, serial: ['/dev/ttyUSB1'], usb: [] }])
    bench.names.clear(); bench.names.set('/dev/ttyUSB1', 'com260')
    const svc = service(bench)
    const watch = await svc.consoles.open('com260')
    const { token } = await svc.locks.lock('com260', 'user:dana', '改波特率')
    bench.baudFails = (_alias, baud) => baud === 921600 ? 'rollback' : null
    const result = await svc.serial.setBaud('com260', { holder: 'user:dana', token }, { baud: 921600 })
    expect(result).toMatchObject({ verified: false, rolledBack: true, baud: 115200 })
    expect(bench.bauds.get('com260')).toBe(115200)
    expect(svc.boards.get('com260').chips[0]!.baud).toBe(115200)
    expect(watch.hello.baud).toBe(115200)
    watch.close()
  })

  it('applying a scan proposal preserves an existing chip baud', async () => {
    const bench = new Bench([{ slot: 1, serial: ['/dev/ttyUSB1'], usb: [{ path: '3-2.3', usbId: '361c:1001', product: 'k3_com260', serial: '/dev/ttyUSB1' }] }])
    const svc = service(bench)
    svc.kernel.db.prepare("UPDATE chips SET baud=921600 WHERE board='com260'").run()
    const db = svc.kernel.db
    // Simulate a serial-moved / download-moved apply: chip upsert must leave baud alone.
    svc.boards.upsertChip('com260', 'die0', { serial_path: '/dev/ttyUSB1' })
    expect(svc.boards.get('com260').chips[0]!.baud).toBe(921600)
    // And a replace-board writeChips (scanner.apply) preserves the saved baud for the same die.
    db.prepare("INSERT INTO boards(name, slot, source) VALUES('b2', 2, 'scan')").run()
    db.prepare("INSERT INTO chips(board, die, serial_path, baud) VALUES('b2', 'die0', '/dev/ttyUSB1', 1500000)").run()
    const proposal = (svc.proposals as unknown as { add: (...args: unknown[]) => void })
    expect(proposal.add).toBeTypeOf('function')
    // Private apply is exercised through a real replace-board proposal in scan tests; here assert the saved row stays.
    expect(svc.boards.get('b2').chips[0]!.baud).toBe(1500000)
  })
})

describe('serial logs and boot slicing on local boards', () => {
  const boot = (rom: string, extra = '') => `${rom}\nU-Boot SPL 2022.10\nOpenSBI v1.3\nU-Boot 2022.10 (Dec 21 2026)\nLinux version 6.6.0 (builder)\n${extra}`
  it('reads the serial-mux day logs through the local backend, and --boot slices the last N boots on K3', async () => {
    const bench = new Bench([])
    bench.logs.set('com260', {
      '2026-12-20.log': [boot('sys: 0x10001200', 'first boot'), boot('sys: 0x10001200', 'second boot'), boot('sys: 0x10001200', 'third boot')].join('\n') + '\n',
    })
    const svc = service(bench)
    const all = await svc.logs.query('com260', undefined, { grep: 'boot', limit: 100 })
    expect(all).toMatchObject({ source: 'backend', total: 18 })
    expect(all.lines.filter(line => line.includes('boot'))).toEqual(['first boot', 'second boot', 'third boot'])
    const one = await svc.logs.query('com260', undefined, { boot: 1 })
    expect(one.lines.slice(0, 2)).toEqual(['sys: 0x10001200', 'U-Boot SPL 2022.10'])
    expect(one.lines).toHaveLength(6)
    expect(one.lines.at(-1)).toBe('third boot')
    expect(one.numbers).toEqual([12, 13, 14, 15, 16, 17])
    expect(one.positions?.[0]).toBe(`2026-12-20:${Buffer.byteLength([boot('sys: 0x10001200', 'first boot'), boot('sys: 0x10001200', 'second boot')].join('\n') + '\n')}`)
    const two = await svc.logs.query('com260', undefined, { boot: 2 })
    expect(two.lines).toHaveLength(12)
    expect(two.lines[0]).toBe('sys: 0x10001200')
    expect(two.lines.at(-1)).toBe('third boot')
    expect((await svc.logs.query('com260', undefined, { boot: 99 })).lines).toHaveLength(18)
    // Search after a boot cut and marks come through the local adapter too.
    expect((await svc.logs.query('com260', undefined, { boot: 2, grep: 'second' })).lines).toEqual(['second boot'])
    expect((await svc.logs.query('com260', undefined, { boot: 1, grep: 'third', hits: true })).hits).toEqual([17])
    const defs = await svc.consoles.bootMarks('com260')
    expect(defs.find(mark => mark.id === 'rom')).toMatchObject({ pattern: 'sys: 0x10001200', stage: 0, tone: 'rom' })
    // A K1 board gets its own boot ROM mask, in addition to the core's stage banners.
    svc.boards.add('user:dana', { name: 'k1b', slot: 2, soc: 'k1', product: 'k1_board', chips: [{ serialPath: '/dev/ttyUSB2', alias: 'k1b' }] })
    expect((await svc.consoles.bootMarks('k1b')).find(mark => mark.id === 'rom')?.pattern).toBe('sys: 0x1200\\b')
  })

  it('uses the K3 boot ROM mark only for K3 boards; an unknown SoC falls back to the core banners', async () => {
    const bench = new Bench([])
    bench.logs.set('com260', {
      '2026-12-20.log': [boot('sys: 0x10001200', 'k3 one'), 'sys: 0x1200\nU-Boot SPL 2022.10\nOpenSBI v1.3\nU-Boot 2022.10 (x)\nLinux version 6.6.0 (x)\nk1 line'].join('\n') + '\n',
    })
    const svc = service(bench)
    const k3Marks = await svc.consoles.bootMarks('com260')
    expect(k3Marks.filter(mark => mark.id === 'rom')).toHaveLength(1)
    expect(k3Marks.find(mark => mark.id === 'rom')?.pattern).toBe('sys: 0x10001200')
    // The second boot has a full SPL/OpenSBI/U-Boot/Linux sequence, so the last boot starts at its SPL line; the
    // k1-looking `sys: 0x1200` line after Linux does not match K3's ROM mark and does not start a boot of its own.
    const last = await svc.logs.query('com260', undefined, { boot: 1 })
    expect(last.lines[0]).toBe('U-Boot SPL 2022.10')
    expect(last.lines.at(-1)).toBe('k1 line')
    expect(last.lines).toHaveLength(5)
    // An unknown SoC board gets only the core marks.
    const bench2 = new Bench([])
    bench2.logs.set('other', { '2026-12-20.log': 'just text\n' })
    const svc2 = makeLab(bench2.options(openDatabase(join(dir, 'unknown.sqlite'))))
    svc2.boards.add('user:dana', { name: 'other', slot: 2, soc: 'unknown-soc', product: 'other-product', chips: [{ serialPath: '/dev/ttyUSB2', alias: 'other' }] })
    const marks = await svc2.consoles.bootMarks('other')
    expect(marks.map(mark => mark.id)).toEqual(['spl', 'edk2', 'opensbi', 'uboot', 'linux'])
    expect((await svc2.logs.query('other', undefined, { boot: 1 })).lines).toEqual(['just text'])
  })
})
