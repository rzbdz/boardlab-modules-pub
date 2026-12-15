/**
 * `follow.ts`: the backend job's lines also reach the run's complete log (`RunReport.line`), tagged with the tool they
 * came from (the job's `flasher`, or a hook's own prefix), so a history detail shows command sequences and output.
 */
import { describe, expect, it } from 'vitest'
import type { Progress, RunReport } from 'boardlab'
import { followJob, reportLog, reportingJob } from './follow.ts'

describe('follow', () => {
  it('reports a host job\'s lines as the run log, under the job\'s flasher', async () => {
    const handle = JSON.stringify({ job: 'flash-1-1', host: 'h1' })
    const progress: Progress = () => {}
    const logged: Array<[string | null, string]> = []
    let source: string | null = null
    const report: RunReport = {
      handle: () => {},
      source: name => { source = name },
      line: text => { logged.push([source, text]) },
    }
    const views = [
      { status: 'running', lines: ['[   0.1s] flash sw1 with goflash (SoC k3): package pkg.zip', 'flash/goflash: goflash (riscv64, v1.0.1) on port 2,1,3: pkg'], next: 2, flasher: 'goflash' },
      { status: 'succeeded', lines: ['flash/flash/goflash: $ goflash -path pkg -port 2,1,3 --json', 'flash/flash/goflash: flash rootfs <- rootfs.ext4'], next: 4 },
    ] as const
    let call = 0
    const out = await followJob(handle, progress, async () => views[call++] as never, { report })
    expect(out).toContain('rootfs.ext4')
    expect(logged.map(([tool, text]) => [tool, text.includes('rootfs.ext4') || text.includes('$ goflash') || text.includes('goflash (')])).toEqual([
      ['goflash', true], ['goflash', true], ['goflash', true], ['goflash', true],
    ])
  })

  it('names the flasher from a hook-prefixed line in progress before the job view reports one', () => {
    const logged: Array<[string | null, string]> = []
    let source: string | null = null
    const report: RunReport = { handle: () => {}, source: name => { source = name }, line: text => { logged.push([source, text]) } }
    const progress = reportingJob((() => {}) as Progress, report)
    progress('[   0.1s] boot k3-a with spacemit-pkg: recipe')
    expect(logged).toEqual([[null, '[   0.1s] boot k3-a with spacemit-pkg: recipe']])
    reportLog(report, 'flash/spacemit-pkg: $ fastboot -s usb:2-1.2 flash bootfs bootfs.ext4')
    expect(logged.at(-1)).toEqual(['spacemit-pkg', 'flash/spacemit-pkg: $ fastboot -s usb:2-1.2 flash bootfs bootfs.ext4'])
    reportLog(report, '[   1.0s] flashing rootfs')
    expect(logged.at(-1)).toEqual([null, '[   1.0s] flashing rootfs'])
  })
})
