/**
 * How a nyaterm bridge's serial ports become boardlab boards, shared by both targets:
 * the better-boardlab module (`nyaterm/index.ts`) and the boardlab-mainline adapter
 * (`targets/boardlab-mainline/nyaterm/index.mjs`). Pure functions, no IO: each target
 * reads the bridge and keeps its own state file, then hands both in here.
 *
 * Three things decide a board:
 * - `bindings`: a person named this port; it is a board always, even when offline.
 * - `observed`: the port was listed as shared; once seen it stays a board — offline
 *   while the port is gone, back when it returns — unless nyaterm stops sharing it or
 *   it is ignored.
 * - `ignored`: a board someone removed on an older bridge (one with no share route).
 *   It is not reported and does not come back by itself; registering the port again
 *   clears the ignore.
 *
 * A port with `shared: false` is closed in nyaterm: it is still enumerated by
 * `/v1/ports` (so "closed here" is told apart from "unplugged") but is never opened,
 * input or logged, and its board leaves the list.
 */

/** Whether an adapter's `uid` names one device, not a model: `vid:pid:serial` with a serial number does. */
export function uniqueIdentity(uid) {
  if (typeof uid !== 'string' || !uid) return false
  const parts = uid.split(':')
  return parts.length >= 3 && parts[0] !== 'port'
}

/** A boardlab-safe name for a port (`/dev/ttyUSB0` → `ttyUSB0`, `COM17` → `COM17`). */
export function slotName(port) {
  const text = String(port ?? '')
  const tail = text.split(/[\\/]/).filter(Boolean).at(-1) ?? text
  const slug = tail.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'port'
}

/** Whether a port is shared with boardlab; an older bridge has no `shared` field and shares every listed port. */
export function isShared(port) {
  return port?.shared !== false
}

/** Whether the bridge lists `shared` on its ports (a bridge new enough for `PUT /v1/ports/<port>/share`). */
export function supportsSharing(ports) {
  return Array.isArray(ports) && ports.some(port => typeof port?.shared === 'boolean')
}

/**
 * The listed port a binding or observed record names: the port id, then the alias a
 * person gave it in nyaterm, then the adapter's stable id when it is unique (a replug
 * can rename a port, but not change the USB serial number).
 */
export function matchPort(ports, ref) {
  const list = Array.isArray(ports) ? ports : []
  if (!ref) return undefined
  if (ref.id) {
    const byId = list.find(port => port?.id === ref.id)
    if (byId) return byId
    const byAlias = list.find(port => port?.alias && port.alias === ref.id)
    if (byAlias) return byAlias
  }
  if (ref.uid && uniqueIdentity(ref.uid)) {
    const byUid = list.find(port => port?.uid === ref.uid)
    if (byUid) return byUid
  }
  return undefined
}

/** The observed record a binding or a port names: by id, else by its unique adapter id. */
export function findObserved(observed, ref) {
  const list = Array.isArray(observed) ? observed : []
  if (!ref) return undefined
  if (ref.id) {
    const byId = list.find(item => item?.id === ref.id)
    if (byId) return byId
  }
  if (ref.uid && uniqueIdentity(ref.uid)) {
    const byUid = list.find(item => item?.uid === ref.uid)
    if (byUid) return byUid
  }
  return undefined
}

/** Whether a port or observed record is hidden by an ignore list: the same port id, or the same unique adapter id. */
export function isIgnored(ignored, record) {
  const list = Array.isArray(ignored) ? ignored : []
  if (!record) return false
  return list.some(item => {
    if (!item) return false
    if (item.id && record.id && item.id === record.id) return true
    return !!(item.uid && record.uid && uniqueIdentity(item.uid) && uniqueIdentity(record.uid) && item.uid === record.uid)
  })
}

/** One observed record's next shape: the bridge's current fields, the original `since` kept. */
function observedNext(port, old, stamp) {
  const next = { ...(old ?? {}), id: port.id }
  if (port.uid) next.uid = port.uid
  else if (!next.uid) delete next.uid
  if (port.alias) next.alias = port.alias
  else delete next.alias
  if (port.detail) next.detail = port.detail
  else if (!next.detail) delete next.detail
  next.since = old?.since ?? stamp
  return next
}

/**
 * Resolve one bridge listing against what was observed before.
 *
 * Returns `{ observed, present, unshared, gone }`:
 * - `observed` is what the state file keeps: the present shared ports and the ones
 *   that left the listing (unplugged), minus ports the bridge now lists as unshared;
 * - `present` pairs each shared listed port with its record (`{ port, record }`);
 * - `unshared` lists the ports the bridge lists as closed (`shared: false`);
 * - `gone` lists the observed records whose port is not listed now (offline boards).
 *
 * A port that re-enumerated under another id but kept its unique adapter id follows
 * its record, so `since` survives a replug and the same board stays in place.
 */
export function applyPorts(observed, ports, now = Date.now()) {
  const list = (Array.isArray(ports) ? ports : []).filter(port => port && typeof port.id === 'string' && port.id)
  const previous = (Array.isArray(observed) ? observed : []).filter(record => record && typeof record.id === 'string' && record.id)
  const stamp = typeof now === 'number' ? now : (Date.parse(String(now ?? '')) || Date.now())

  const byId = new Map(list.map(port => [port.id, port]))
  const matched = new Map()
  const taken = new Set()
  for (const record of previous) {
    const port = byId.get(record.id)
    if (port && !taken.has(port.id)) {
      matched.set(record, port)
      taken.add(port.id)
    }
  }
  for (const record of previous) {
    if (matched.has(record) || !record.uid || !uniqueIdentity(record.uid)) continue
    const port = list.find(item => !taken.has(item.id) && item.uid === record.uid)
    if (port) {
      matched.set(record, port)
      taken.add(port.id)
    }
  }

  const nextObserved = []
  const present = []
  const unshared = []
  const gone = []
  const seenPorts = new Set()
  const seenGone = new Set()
  for (const record of previous) {
    const port = matched.get(record)
    if (!port) {
      const key = record.uid && uniqueIdentity(record.uid) ? `uid:${record.uid}` : `id:${record.id}`
      if (seenGone.has(key)) continue
      seenGone.add(key)
      const kept = { ...record, since: typeof record.since === 'number' ? record.since : stamp }
      gone.push(kept)
      nextObserved.push(kept)
      continue
    }
    if (seenPorts.has(port.id)) continue
    seenPorts.add(port.id)
    if (!isShared(port)) {
      unshared.push(port)
      continue
    }
    const next = observedNext(port, record, stamp)
    nextObserved.push(next)
    present.push({ port, record: next })
  }
  for (const port of list) {
    if (seenPorts.has(port.id)) continue
    seenPorts.add(port.id)
    if (!isShared(port)) {
      unshared.push(port)
      continue
    }
    const next = observedNext(port, undefined, stamp)
    nextObserved.push(next)
    present.push({ port, record: next })
  }
  return { observed: nextObserved, present, unshared, gone }
}
