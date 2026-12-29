export interface PolicyPort {
  id: string
  device?: string | null
  alias?: string | null
  baud?: number
  state?: 'open' | 'closed' | 'error' | string
  shared?: boolean
  uid?: string | null
  detail?: string | null
  note?: string | null
}

export interface PolicyBinding {
  name: string
  port: string
  model?: string | null
  soc?: string | null
  uid?: string | null
}

export interface PolicyObserved {
  id: string
  uid?: string | null
  alias?: string | null
  detail?: string | null
  since: number
}

export interface PolicyIgnored {
  id: string
  uid?: string | null
  at?: string | number
}

export interface PolicyRef {
  id?: string | null
  uid?: string | null
}

export interface PolicyResolved {
  observed: PolicyObserved[]
  present: Array<{ port: PolicyPort, record: PolicyObserved }>
  unshared: PolicyPort[]
  gone: PolicyObserved[]
}

export function uniqueIdentity(uid: unknown): boolean
export function slotName(port: unknown): string
export function isShared(port: PolicyPort | null | undefined): boolean
export function supportsSharing(ports: PolicyPort[] | null | undefined): boolean
export function matchPort(ports: PolicyPort[], ref: PolicyRef | null | undefined): PolicyPort | undefined
export function findObserved(observed: PolicyObserved[], ref: PolicyRef | null | undefined): PolicyObserved | undefined
export function isIgnored(ignored: PolicyIgnored[], record: PolicyRef | null | undefined): boolean
export function applyPorts(observed: PolicyObserved[], ports: PolicyPort[], now?: number | string): PolicyResolved
