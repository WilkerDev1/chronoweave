// Phone ↔ Wear OS bridge (Tauri Android only).
//
// The Android shell exposes `wear_*` commands (apps/desktop/src-tauri/src/mobile.rs)
// that hand data to the `wear-bridge` Kotlin module, which talks to the watch over
// the Wear Data Layer (Bluetooth). When the WebView signs in over HTTP, the bridge
// would otherwise never learn the token (`NO_CREDENTIALS`) nor receive snapshots.
//
// Every call is a safe no-op outside the Tauri shell, and the bridge switches itself
// off for the session after the first `unsupported_on_desktop` answer (Linux/Windows
// builds), so callers never need to check the platform.

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

export interface ConnectedWatch {
  id: string
  display_name: string
  is_nearby: boolean
  has_app: boolean
}

const UNSUPPORTED = 'unsupported_on_desktop'

let unsupported = false
/** Last credentials handed over, to skip identical repeats (every refresh, every boot). */
let lastCreds: string | null = null

function tauri(): TauriInternals | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function' ? w.__TAURI_INTERNALS__ : null
}

function errorCode(e: unknown): string | undefined {
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  if (typeof e === 'string' && e.includes(UNSUPPORTED)) return UNSUPPORTED
  return undefined
}

/** `true` while the bridge may exist (inside Tauri and not yet refused as desktop). */
export function isWearBridgeAvailable(): boolean {
  return !unsupported && tauri() !== null
}

/**
 * Invokes a bridge command. Resolves `null` when there is no bridge (browser,
 * desktop shell) or the call failed; failures are logged at debug level only:
 * the watch is a convenience and must never break the phone UI.
 */
async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T | null> {
  const t = unsupported ? null : tauri()
  if (!t) return null
  try {
    return (await t.invoke(cmd, args)) as T
  } catch (e) {
    if (errorCode(e) === UNSUPPORTED) unsupported = true
    else console.debug(`[cw] wear bridge ${cmd} failed`, e)
    return null
  }
}

function cleanServerUrl(serverUrl: string): string | null {
  const url = serverUrl.trim().replace(/\/+$/, '')
  return /^https?:\/\/[^/]/i.test(url) ? url : null
}

/**
 * Stores server URL + access token in the bridge (Android Keystore) so watch taps
 * reach the server even while the app is closed. Call on login, register, restore
 * and every token refresh. Identical repeats are skipped.
 */
export function syncWearCredentials(serverUrl: string, accessToken: string): void {
  const url = cleanServerUrl(serverUrl)
  if (!url || !accessToken || !isWearBridgeAvailable()) return
  const key = `${url}\n${accessToken}`
  if (key === lastCreds) return
  lastCreds = key
  void call<unknown>('wear_save_sync_creds', { server_url: url, access_token: accessToken }).then((res) => {
    // Let the next call retry if the bridge refused these credentials.
    if (res === null && lastCreds === key) lastCreds = null
  })
}

/** Sign-out / disabled account: the bridge forgets token, offline queue and cached snapshot. */
export function clearWearCredentials(): void {
  lastCreds = null
  if (!isWearBridgeAvailable()) return
  void call<unknown>('wear_clear_sync_creds', {})
}

/** Sends a `GET /api/v1/wear/snapshot` JSON body to the connected watches. */
export function pushWearSnapshot(snapshotJson: string): void {
  if (!snapshotJson || !isWearBridgeAvailable()) return
  void call<unknown>('wear_push_snapshot', { snapshot_json: snapshotJson })
}

/**
 * «Vincular reloj» over Bluetooth: sends server URL + pairing code to nearby watches.
 * Resolves `{ reached }` (watches that got it) or `null` without a bridge.
 */
export async function pushWearPairConfig(
  serverUrl: string,
  pairingCode: string,
  ttlMs?: number,
): Promise<{ reached: number } | null> {
  const url = cleanServerUrl(serverUrl)
  if (!url || !pairingCode) return null
  const res = await call<{ reached?: unknown } | null>('wear_push_pair_config', {
    server_url: url,
    pairing_code: pairingCode,
    ...(typeof ttlMs === 'number' && ttlMs > 0 ? { ttl_ms: Math.round(ttlMs) } : {}),
  })
  if (!res || typeof res !== 'object') return null
  const reached = typeof res.reached === 'number' ? res.reached : 0
  return { reached }
}

/** Watches paired with this phone (empty without a bridge). */
export async function listConnectedWatches(): Promise<ConnectedWatch[]> {
  const res = await call<unknown>('wear_list_watches', {})
  const list = Array.isArray(res) ? res : res && typeof res === 'object' ? (res as { watches?: unknown }).watches : null
  if (!Array.isArray(list)) return []
  return list
    .filter((w): w is Record<string, unknown> => !!w && typeof w === 'object' && typeof (w as { id?: unknown }).id === 'string')
    .map((w) => ({
      id: w.id as string,
      display_name: typeof w.display_name === 'string' && w.display_name ? w.display_name : 'Reloj',
      is_nearby: w.is_nearby === true,
      has_app: w.has_app === true,
    }))
}

/** Test hook: forget the cached state (e.g. between unit tests). */
export function resetWearBridgeForTests(): void {
  unsupported = false
  lastCreds = null
}
