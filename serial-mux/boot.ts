/**
 * The console lines that open a boot on a serial-mux port, from the SoC the board reports: the boot ROM's mask
 * (the first line its boot ROM prints after a reset), as the backend that knows the board's SoC reports it.
 * The core's own banners (U-Boot SPL, OpenSBI, U-Boot, Linux) are added by the core; an unknown SoC adds none.
 */
import type { BootMark } from 'boardlab'

/** Boot marks for a known SoC; an unknown SoC has none (the core's banners still split boots). */
export function bootMarksForSoc(soc: string | null | undefined): BootMark[] {
  const name = (soc ?? '').trim().toLowerCase()
  if (name === 'k3' || /^k3[_-]/.test(name)) return [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x10001200', flags: '', stage: 0, tone: 'rom' }]
  if (name === 'k1' || /^k1[_-]/.test(name)) return [{ id: 'rom', title: 'Boot ROM', pattern: 'sys: 0x1200\\b', flags: '', stage: 0, tone: 'rom' }]
  return []
}
