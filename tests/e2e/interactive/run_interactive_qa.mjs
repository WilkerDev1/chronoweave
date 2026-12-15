#!/usr/bin/env node
// ChronoWeave — interactive full-stack QA harness (zero npm deps, Node >= 22).
//
//   node tests/e2e/interactive/run_interactive_qa.mjs [--port 14399] [--out DIR] [--chromium /usr/bin/chromium]
//        [--server target/debug/tracker-server] [--web apps/web/dist] [--keep-db] [--timeout-scale 2]
//
// --timeout-scale (or QA_TIMEOUT_SCALE) multiplies every wait: use it on slow or
// power-limited machines so slowness is not reported as a failure.
//
// Boots the real compiled Rust server against a throw-away SQLite DB, drives a
// headless Chromium over the raw DevTools protocol with real mouse / keyboard /
// file-chooser input, and walks every user flow end to end:
//   CORS (second server with CHRONOWEAVE_PUBLIC_URL) → auth → catalog →
//   concurrent timers → manual / dial registration → calendar (+ drag/resize/keyboard) →
//   bitácora → goals (form + dial) → reports → Wear OS pairing → sheet dirty guard →
//   theme/trash/backup → logout clears focus → mobile (bottom bar + «Más») .
// Every HTTP response >= 400, console error, page exception and error snackbar
// is captured. Results land in <out>/results.json and screenshots in <out>/.
// The server process and the temp DB directory are always cleaned up.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const argv = process.argv.slice(2)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}
const flag = (n) => argv.includes(`--${n}`)

const PORT = Number(opt('port', '14399'))
const BASE = `http://127.0.0.1:${PORT}`
const SERVER_BIN = resolve(opt('server', join(ROOT, 'target/debug/tracker-server')))
const WEB_DIR = resolve(opt('web', join(ROOT, 'apps/web/dist')))
const CHROMIUM = opt('chromium', '/usr/bin/chromium')
const TMP = `/tmp/cw-interactive-qa-${process.pid}`
const OUT = resolve(opt('out', join(tmpdir(), `cw-interactive-qa-out-${Date.now()}`)))
const DOWNLOADS = join(OUT, 'downloads')
const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844 }

const SCALE = Math.max(1, Number(opt('timeout-scale', process.env.QA_TIMEOUT_SCALE ?? '1')) || 1)
const T = (ms) => Math.round(ms * SCALE)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// Result bookkeeping
// ---------------------------------------------------------------------------
const results = []
const httpErrors = []
const consoleErrors = []
const snacks = []
const apiLog = []
let flow = 'setup'
const rec = (status, name, detail = '') => {
  const row = { flow, name, status, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }
  results.push(row)
  const tag = { PASS: '\x1b[32mPASS\x1b[0m', FAIL: '\x1b[31mFAIL\x1b[0m', WARN: '\x1b[33mWARN\x1b[0m', INFO: '\x1b[36mINFO\x1b[0m' }[status] ?? status
  console.log(`  [${tag}] ${flow} :: ${name}${row.detail ? ` — ${row.detail.slice(0, 400)}` : ''}`)
  return status === 'PASS'
}
const expect = (cond, name, detail = '') => rec(cond ? 'PASS' : 'FAIL', name, detail)
const soft = (cond, name, detail = '') => rec(cond ? 'PASS' : 'WARN', name, detail)

// ---------------------------------------------------------------------------
// Tiny valid PNG (RGBA gradient) without deps
// ---------------------------------------------------------------------------
function makePng(path, w = 24, h = 24) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4
      raw[o] = 20 + x * 8
      raw[o + 1] = 120 + y * 4
      raw[o + 2] = 140
      raw[o + 3] = 255
    }
  }
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  writeFileSync(path, png)
  return png.length
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------
let server = null
const extraServers = new Set()
/** Spawns the server on `port` with a fresh DB under `dir`; resolves once /health answers. */
async function spawnServer(port, dir, extraEnv = {}) {
  mkdirSync(dir, { recursive: true })
  const log = []
  // Strip inherited CHRONOWEAVE_* / TRACKER_* so the developer's shell cannot change the run.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CHRONOWEAVE|TRACKER)_/.test(k)))
  const proc = spawn(SERVER_BIN, [], {
    env: {
      ...env,
      TRACKER_BIND: `127.0.0.1:${port}`,
      TRACKER_DB_PATH: join(dir, 'tracker.db'),
      TRACKER_WEB_DIR: WEB_DIR,
      RUST_LOG: process.env.RUST_LOG ?? 'warn,tracker_server=info',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  proc.stdout.on('data', (d) => log.push(String(d)))
  proc.stderr.on('data', (d) => log.push(String(d)))
  proc.on('exit', (code) => log.push(`[server exited ${code}]`))
  for (let i = 0; i < T(300); i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`)
      if (r.ok) return { proc, log }
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null) break
    await sleep(100)
  }
  proc.kill('SIGKILL')
  throw new Error(`server on :${port} did not become healthy: ${log.join('').slice(-1500)}`)
}
async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return
  proc.kill('SIGTERM')
  for (let i = 0; i < 30 && proc.exitCode === null; i++) await sleep(100)
  if (proc.exitCode === null) proc.kill('SIGKILL')
}
async function startServer() {
  const s = await spawnServer(PORT, TMP)
  server = s.proc
  return s.log
}

// ---------------------------------------------------------------------------
// Chromium over CDP
// ---------------------------------------------------------------------------
let chrome = null
let profile = null
async function launchChromium() {
  profile = mkdtempSync(join(tmpdir(), 'cw-iqa-profile-'))
  chrome = spawn(
    CHROMIUM,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const wsUrl = await new Promise((res, rej) => {
    let buf = ''
    const t = setTimeout(() => rej(new Error('Chromium did not expose DevTools in time')), T(20_000))
    chrome.stderr.on('data', (d) => {
      buf += d
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) {
        clearTimeout(t)
        res(m[1])
      }
    })
    chrome.on('exit', (c) => {
      clearTimeout(t)
      rej(new Error(`Chromium exited (${c}): ${buf.slice(-300)}`))
    })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('CDP socket failed'))
  })
  let id = 0
  const pending = new Map()
  const listeners = new Set()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString())
    if (msg.id && pending.has(msg.id)) {
      const { res, rej, method } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result)
    } else for (const l of listeners) l(msg)
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const msgId = ++id
      pending.set(msgId, { res, rej, method })
      ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  return { ws, send, listeners }
}

// In-page helper, installed on every document.
function qaInit() {
  if (window.__qa) return
  let seq = 0
  window.__qaSnacks = []
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'
  }
  const text = (el) => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
  const watchSnacks = () => {
    new MutationObserver(() => {
      document.querySelectorAll('.snackbar').forEach((s) => {
        if (s.__qaSeen) return
        s.__qaSeen = true
        window.__qaSnacks.push({ t: Date.now(), tone: s.getAttribute('data-tone') || 'info', text: text(s) })
      })
    }).observe(document.documentElement, { childList: true, subtree: true })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchSnacks)
  else watchSnacks()
  window.__qa = {
    text,
    visible,
    root(within) {
      if (within === 'document') return document
      if (within) return document.querySelector(within)
      return [...document.querySelectorAll('dialog[open]')].pop() || document
    },
    all(spec) {
      const root = this.root(spec.within)
      if (!root) return []
      let els = [...root.querySelectorAll(spec.sel || '*')]
      if (spec.text != null)
        els = els.filter((e) => {
          const t = text(e)
          const a = e.getAttribute('aria-label') || ''
          return spec.exact ? t === spec.text || a === spec.text : t.includes(spec.text) || a.includes(spec.text)
        })
      if (spec.visible !== false) els = els.filter(visible)
      return els
    },
    mark(spec) {
      const els = this.all(spec)
      const el = spec.nth != null ? els[spec.nth] : spec.last ? els[els.length - 1] : els[0]
      if (!el) return null
      if (!el.dataset.qa) el.dataset.qa = `q${++seq}`
      return el.dataset.qa
    },
    setValue(el, v) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    },
  }
}

class Page {
  constructor(cdp, sid, targetId) {
    this.cdp = cdp
    this.sid = sid
    this.targetId = targetId
    this.reqs = new Map()
    this.waiters = new Set()
    cdp.listeners.add((m) => this.onEvent(m))
  }
  send(method, params = {}) {
    return this.cdp.send(method, params, this.sid)
  }
  onEvent(m) {
    if (m.sessionId !== this.sid) return
    const p = m.params
    switch (m.method) {
      case 'Network.requestWillBeSent':
        this.reqs.set(p.requestId, { method: p.request.method, url: p.request.url, postData: p.request.postData, flow })
        break
      case 'Network.responseReceived': {
        const r = this.reqs.get(p.requestId) ?? { method: '?', url: p.response.url, flow }
        r.status = p.response.status
        r.mime = p.response.mimeType
        if (r.url.includes('/api/v1/')) apiLog.push({ flow, method: r.method, path: r.url.replace(BASE, ''), status: r.status })
        for (const w of [...this.waiters]) {
          if (w.pred(r)) {
            this.waiters.delete(w)
            clearTimeout(w.timer)
            w.res({ ...r, requestId: p.requestId })
          }
        }
        break
      }
      case 'Network.loadingFinished': {
        const r = this.reqs.get(p.requestId)
        if (r && r.status >= 400) {
          this.send('Network.getResponseBody', { requestId: p.requestId })
            .then((b) => (r.body = b.body?.slice(0, 600)))
            .catch(() => undefined)
            .finally(() => httpErrors.push({ flow: r.flow, method: r.method, url: r.url.replace(BASE, ''), status: r.status, request: r.postData?.slice(0, 600) ?? null, get response() { return r.body ?? null } }))
        }
        break
      }
      case 'Network.loadingFailed': {
        const r = this.reqs.get(p.requestId)
        if (r && !p.canceled) httpErrors.push({ flow, method: r.method, url: r.url.replace(BASE, ''), status: 0, request: r.postData ?? null, response: p.errorText })
        break
      }
      case 'Runtime.consoleAPICalled':
        if (p.type === 'error' || p.type === 'assert')
          consoleErrors.push({ flow, kind: `console.${p.type}`, text: p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 500) })
        break
      case 'Runtime.exceptionThrown':
        consoleErrors.push({ flow, kind: 'pageerror', text: (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).slice(0, 800) })
        break
      case 'Log.entryAdded':
        if (p.entry.level === 'error') consoleErrors.push({ flow, kind: `log.${p.entry.source}`, text: `${p.entry.text} ${p.entry.url ?? ''}`.trim().slice(0, 500) })
        break
    }
  }
  /** Resolves with the first response matching method+path regex. Arm BEFORE the action. */
  waitResponse(method, pathRe, ms = 10_000) {
    return new Promise((res) => {
      const w = {
        pred: (r) => (method === '*' || r.method === method) && pathRe.test(r.url.replace(BASE, '')),
        res,
        timer: setTimeout(() => {
          this.waiters.delete(w)
          res(null)
        }, T(ms)),
      }
      this.waiters.add(w)
    })
  }
  async body(requestId) {
    try {
      const b = await this.send('Network.getResponseBody', { requestId })
      return b.base64Encoded ? Buffer.from(b.body, 'base64').toString() : b.body
    } catch {
      return null
    }
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text} :: ${expr.slice(0, 200)}`)
    return r.result.value
  }
  async waitFor(expr, ms = 8000, what = expr) {
    ms = T(ms)
    const end = Date.now() + ms
    let last
    while (Date.now() < end) {
      try {
        last = await this.eval(expr)
        if (last) return last
      } catch {
        /* page navigating */
      }
      await sleep(100)
    }
    throw new Error(`timeout (${ms}ms) waiting for: ${what.slice(0, 200)}`)
  }
  async mark(spec, ms = 6000) {
    const s = JSON.stringify(spec)
    return this.waitFor(`window.__qa && __qa.mark(${s})`, ms, `element ${s}`)
  }
  sel(id) {
    return `[data-qa="${id}"]`
  }
  async count(spec) {
    return this.eval(`__qa.all(${JSON.stringify(spec)}).length`)
  }
  async texts(spec) {
    return this.eval(`__qa.all(${JSON.stringify(spec)}).map(e => __qa.text(e))`)
  }
  async center(id) {
    return this.eval(`(() => {
      const el = document.querySelector('[data-qa="${id}"]')
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      const x = r.left + r.width / 2, y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return { x, y, w: r.width, h: r.height, top: r.top, bottom: r.bottom, ok: !!hit && (hit === el || el.contains(hit)),
        hit: hit ? hit.tagName.toLowerCase() + (hit.className && typeof hit.className === 'string' ? '.' + hit.className.split(' ').join('.') : '') : null }
    })()`)
  }
  async mouse(type, x, y, buttons = 0) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' })
  }
  /** Real mouse click at the element centre; falls back to el.click() and reports if it is obscured. */
  async click(spec, ms) {
    const id = await this.mark(spec, ms)
    const c = await this.center(id)
    if (!c.ok) {
      rec('WARN', `click target obscured: ${JSON.stringify(spec)}`, `hit=${c.hit}; used element.click() fallback`)
      await this.eval(`document.querySelector('[data-qa="${id}"]').click()`)
      return id
    }
    await this.mouse('mouseMoved', c.x, c.y)
    await this.mouse('mousePressed', c.x, c.y, 1)
    await this.mouse('mouseReleased', c.x, c.y)
    return id
  }
  async type(spec, text, { clear = true } = {}) {
    const id = await this.mark(spec)
    await this.eval(`(() => { const el = document.querySelector('[data-qa="${id}"]'); el.focus(); ${clear ? "__qa.setValue(el, '')" : ''} })()`)
    await this.send('Input.insertText', { text })
    return id
  }
  async setValue(spec, value) {
    const id = await this.mark(spec)
    await this.eval(`__qa.setValue(document.querySelector('[data-qa="${id}"]'), ${JSON.stringify(String(value))})`)
    return id
  }
  async selectByText(spec, optionText) {
    const id = await this.mark(spec)
    const ok = await this.eval(`(() => {
      const el = document.querySelector('[data-qa="${id}"]')
      const o = [...el.options].find(o => o.textContent.includes(${JSON.stringify(optionText)}))
      if (!o) return false
      __qa.setValue(el, o.value); return o.value
    })()`)
    if (!ok) throw new Error(`option "${optionText}" not found in ${JSON.stringify(spec)}`)
    return ok
  }
  async key(key, { shift = false } = {}) {
    const map = {
      ' ': { code: 'Space', vk: 32, text: ' ' },
      ArrowDown: { code: 'ArrowDown', vk: 40 },
      ArrowUp: { code: 'ArrowUp', vk: 38 },
      ArrowLeft: { code: 'ArrowLeft', vk: 37 },
      ArrowRight: { code: 'ArrowRight', vk: 39 },
      Enter: { code: 'Enter', vk: 13, text: '\r' },
      Escape: { code: 'Escape', vk: 27 },
      Home: { code: 'Home', vk: 36 },
      End: { code: 'End', vk: 35 },
      PageUp: { code: 'PageUp', vk: 33 },
      PageDown: { code: 'PageDown', vk: 34 },
    }[key]
    const base = { key, code: map.code, windowsVirtualKeyCode: map.vk, nativeVirtualKeyCode: map.vk, modifiers: shift ? 8 : 0 }
    await this.send('Input.dispatchKeyEvent', { type: map.text ? 'keyDown' : 'rawKeyDown', ...base, ...(map.text ? { text: map.text, unmodifiedText: map.text } : {}) })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }
  async setFiles(spec, files) {
    const id = await this.mark({ visible: false, ...spec })
    const r = await this.send('Runtime.evaluate', { expression: `document.querySelector('[data-qa="${id}"]')` })
    await this.send('DOM.setFileInputFiles', { files, objectId: r.result.objectId })
  }
  async goto(url) {
    await this.send('Page.navigate', { url })
    await this.waitFor(`document.readyState === 'complete'`, 15_000)
  }
  async reload() {
    await this.send('Page.reload', { ignoreCache: false })
    await sleep(300)
    await this.waitFor(`document.readyState === 'complete' && !!window.__qa`, 15_000)
  }
  async viewport({ width, height }) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 })
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: width < 600, maxTouchPoints: width < 600 ? 5 : 1 })
  }
  async shot(name) {
    try {
      const s = await this.send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(OUT, `${name}.png`), Buffer.from(s.data, 'base64'))
    } catch (e) {
      rec('INFO', `screenshot ${name} failed`, e.message)
    }
  }
  async snacksSince(t) {
    return (await this.eval(`window.__qaSnacks || []`)).filter((s) => s.t >= t)
  }
}

// Downloads ------------------------------------------------------------------
const downloads = new Map()
function trackDownloads(cdp) {
  cdp.listeners.add((m) => {
    if (m.method === 'Browser.downloadWillBegin') downloads.set(m.params.guid, { guid: m.params.guid, name: m.params.suggestedFilename, url: m.params.url, state: 'started', t: Date.now() })
    if (m.method === 'Browser.downloadProgress') {
      const d = downloads.get(m.params.guid)
      if (d) d.state = m.params.state
    }
  })
}
async function waitDownload(after, pred, ms = 10_000) {
  const end = Date.now() + T(ms)
  while (Date.now() < end) {
    const d = [...downloads.values()].find((x) => x.t >= after && pred(x) && x.state === 'completed')
    if (d) return { ...d, path: join(DOWNLOADS, d.guid) }
    await sleep(100)
  }
  return [...downloads.values()].find((x) => x.t >= after && pred(x)) ?? null
}

// ---------------------------------------------------------------------------
// Direct API helper (verification only — the UI drives every mutation)
// ---------------------------------------------------------------------------
let page
async function api(method, path, body) {
  const tok = await page.eval(`(JSON.parse(localStorage.getItem('cw.session') || 'null') || {}).access_token || null`)
  const r = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: r.status, body: json }
}
const list = (b, ...keys) => (Array.isArray(b) ? b : (keys.map((k) => b?.[k]).find(Array.isArray) ?? []))

// Wall-clock string (YYYY-MM-DDTHH:mm) of an instant in a time zone.
function wall(ms, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  )
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}
const hueOf = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (!d) return 0
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return (h * 60 + 360) % 360
}
const entrySecs = (e) =>
  (e.segments ?? []).reduce((a, s) => a + ((s.ended_at ? Date.parse(s.ended_at) : Date.now()) - Date.parse(s.started_at)) / 1000, 0)

// Shared state between flows
const S = {
  email: `qa+${Date.now()}@chronoweave.test`,
  password: 'QaPassw0rd!2026',
  name: 'Ada QA Tester',
  client: 'Cliente QA Norte',
  project: 'Proyecto QA Océano',
  task: 'Tarea QA Diseño',
  tag: 'qa-foco',
  quick: 'Pin Wear QA',
  quickDesc: 'Sesión fijada QA',
  timer1: 'QA Timer Uno',
  manualDesc: 'QA Registro manual',
  dialDesc: 'QA Registro dial',
  plan: 'QA Plan bloque',
  logged: 'QA Registro real',
  loggedEdited: 'QA Registro real editado',
  notes: '## Notas QA\n\n- punto con **negrita**\n- enlace [ejemplo](https://example.com)\n\n`código` en línea',
  dialGoal: 'Meta dial QA',
  guardGoal: 'Borrador QA sin guardar',
  focusDesc: 'QA Foco veinticinco',
  png: join(TMP, 'qa-attachment.png'),
}

async function step(name, fn) {
  flow = name
  console.log(`\n▶ ${name}`)
  const t0 = Date.now()
  try {
    await fn()
  } catch (e) {
    rec('FAIL', 'flow aborted by exception', e.stack?.split('\n').slice(0, 3).join(' | ') ?? String(e))
    await page.shot(`${name}-error`)
  }
  for (const s of await page.snacksSince(t0).catch(() => [])) rec(s.tone === 'error' ? 'WARN' : 'INFO', `snackbar (${s.tone})`, s.text)
  await page.shot(name)
}

/** Desktop navigation through the rail (the rail also holds Proyectos). */
const go = async (hash) => {
  await page.click({ within: 'document', sel: `.shell-rail a[href="${hash}"]` })
  await page.waitFor(`location.hash === ${JSON.stringify(hash)}`, 4000)
  await sleep(350)
}
const closeTopDialog = async () => {
  await page.eval(`(() => { const d = [...document.querySelectorAll('dialog[open]')].pop(); d && d.close() })()`)
  await sleep(200)
}
const openDialogs = () => page.eval(`document.querySelectorAll('dialog[open]').length`)

/** Opens the avatar (account) menu if needed and picks the item whose text or aria-label contains `item`. */
async function accountMenu(item) {
  if (!(await page.eval(`!!document.querySelector('#account-menu')`))) await page.click({ within: 'document', sel: '.topbar button.avatar-btn' })
  await page.waitFor(`!!document.querySelector('#account-menu')`, 3000, 'account menu')
  await page.click({ within: '#account-menu', sel: 'button[role="menuitem"]', text: item })
}
async function closeAccountMenu() {
  if (!(await page.eval(`!!document.querySelector('#account-menu')`))) return
  await page.eval(`document.querySelector('#account-menu button[role="menuitem"]')?.focus()`)
  await page.key('Escape')
  await page.waitFor(`!document.querySelector('#account-menu')`, 2000).catch(() => null)
}
async function settingsTz() {
  const settings = (await api('GET', '/settings')).body
  return settings?.timezone ?? settings?.settings?.timezone ?? 'UTC'
}
async function loginForm(email, password) {
  await page.waitFor(`!!document.querySelector('.auth-card')`, 8000, 'auth screen')
  await page.click({ within: 'document', sel: 'button[role="tab"]', text: 'Iniciar sesión' })
  await page.type({ within: 'document', sel: 'input[type="email"]' }, email)
  await page.type({ within: 'document', sel: '#auth-pass' }, password)
  const w = page.waitResponse('POST', /\/auth\/login$/)
  await page.click({ within: 'document', sel: 'form.form-stack button[type="submit"]', text: 'Entrar' })
  return w
}
/** Real mouse drag along a circle around (cx, cy), from angle a0 to a1 (degrees, 0 = 12 o'clock, clockwise). */
async function arcDrag(cx, cy, radius, a0, a1, steps = 12) {
  const pt = (deg) => {
    const t = (deg * Math.PI) / 180
    return { x: cx + radius * Math.sin(t), y: cy - radius * Math.cos(t) }
  }
  const p0 = pt(a0)
  await page.mouse('mouseMoved', p0.x, p0.y)
  await page.mouse('mousePressed', p0.x, p0.y, 1)
  for (let i = 1; i <= steps; i++) {
    const p = pt(a0 + ((a1 - a0) * i) / steps)
    await page.mouse('mouseMoved', p.x, p.y, 1)
    await sleep(15)
  }
  const p1 = pt(a1)
  await page.mouse('mouseReleased', p1.x, p1.y)
  await sleep(200)
}
/** Geometry of a dial handle relative to the dial's SVG centre. */
async function dialHandleGeom(handleSel, scroll = true) {
  if (scroll) {
    await page.eval(`document.querySelector(${JSON.stringify(handleSel)})?.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    // Let any smooth scroll settle: the stage must stay put for 3 consecutive frames.
    await page.waitFor(`new Promise(res => { const h = document.querySelector(${JSON.stringify(handleSel)}); let last = null, same = 0, n = 0; const f = () => { const t = h.getBoundingClientRect().top; same = t === last ? same + 1 : 0; last = t; if (same >= 3 || ++n > 120) res(true); else requestAnimationFrame(f) }; requestAnimationFrame(f) })`, 4000)
  }
  return page.eval(`(() => {
    const h = document.querySelector(${JSON.stringify(handleSel)})
    if (!h) return null
    const svg = h.closest('.cw-dial__stage').querySelector('svg.cw-dial__svg').getBoundingClientRect()
    const r = h.getBoundingClientRect()
    const cx = svg.left + svg.width / 2, cy = svg.top + svg.height / 2
    const hx = r.left + r.width / 2, hy = r.top + r.height / 2
    const deg = ((Math.atan2(hx - cx, -(hy - cy)) * 180) / Math.PI + 360) % 360
    return { cx, cy, svgTop: svg.top, radius: Math.hypot(hx - cx, hy - cy), deg, now: Number(h.getAttribute('aria-valuenow')), text: h.getAttribute('aria-valuetext') }
  })()`)
}
const parseJson = (t) => {
  try {
    return JSON.parse(t ?? 'null')
  } catch {
    return null
  }
}

// ===========================================================================
// Flows
// ===========================================================================

/**
 * CORS for the native apps: a second, throw-away server started with
 * CHRONOWEAVE_PUBLIC_URL (and no CHRONOWEAVE_CORS_ORIGINS) must answer the Tauri
 * webview origins as well as its public origin, and nothing else.
 */
async function flowCors() {
  const port = PORT + 1
  const dir = `${TMP}-cors`
  const publicUrl = 'https://cw.qa.example'
  const s = await spawnServer(port, dir, { CHRONOWEAVE_PUBLIC_URL: `${publicUrl}/` })
  extraServers.add(s.proc)
  const base = `http://127.0.0.1:${port}`
  try {
    const pre = await fetch(`${base}/api/v1/auth/login`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://tauri.localhost', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' },
    })
    const h = (r, k) => r.headers.get(k) ?? ''
    expect(
      pre.status < 300 && h(pre, 'access-control-allow-origin') === 'http://tauri.localhost' && /POST/i.test(h(pre, 'access-control-allow-methods')) && /authorization/i.test(h(pre, 'access-control-allow-headers')) && /content-type/i.test(h(pre, 'access-control-allow-headers')),
      'preflight from http://tauri.localhost allowed (POST, Authorization, Content-Type)',
      `status=${pre.status} allow-origin=${h(pre, 'access-control-allow-origin')} methods=${h(pre, 'access-control-allow-methods')} headers=${h(pre, 'access-control-allow-headers')}`,
    )
    const get = await fetch(`${base}/api/v1/auth/providers`, { headers: { Origin: 'http://tauri.localhost' } })
    expect(get.ok && h(get, 'access-control-allow-origin') === 'http://tauri.localhost', 'GET from http://tauri.localhost carries Access-Control-Allow-Origin', `status=${get.status} allow-origin=${h(get, 'access-control-allow-origin') || '(none)'}`)
    const reg = await fetch(`${base}/api/v1/auth/register`, {
      method: 'POST',
      headers: { Origin: 'http://tauri.localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `cors+${Date.now()}@chronoweave.test`, password: 'CorsPassw0rd!', display_name: 'Cors QA', timezone: 'UTC' }),
    })
    expect(reg.status < 300 && h(reg, 'access-control-allow-origin') === 'http://tauri.localhost', 'POST /auth/register from http://tauri.localhost succeeds with CORS header', `status=${reg.status} allow-origin=${h(reg, 'access-control-allow-origin') || '(none)'}`)
    for (const o of ['tauri://localhost', 'https://tauri.localhost', publicUrl]) {
      const r = await fetch(`${base}/api/v1/auth/providers`, { headers: { Origin: o } })
      expect(h(r, 'access-control-allow-origin') === o, `origin ${o} allowed`, `allow-origin=${h(r, 'access-control-allow-origin') || '(none)'}`)
    }
    const evil = await fetch(`${base}/api/v1/auth/login`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })
    expect(!h(evil, 'access-control-allow-origin'), 'foreign origin gets no Access-Control-Allow-Origin', `status=${evil.status} allow-origin=${h(evil, 'access-control-allow-origin') || '(none)'}`)
  } finally {
    await stopProc(s.proc)
    extraServers.delete(s.proc)
    rmSync(dir, { recursive: true, force: true })
  }
}

async function flowAuth() {
  await page.goto(`${BASE}/`)
  await page.waitFor(`!!document.querySelector('.auth-card')`, 15_000, 'auth screen')
  expect(true, 'auth screen renders on first visit')
  const probe = await page.waitFor(
    `(() => { const b = document.querySelector('.auth-card .server-box'); return b && b.dataset.status !== 'syncing' && { status: b.dataset.status, text: b.querySelector('.server-status')?.textContent, host: b.querySelector('.server-host')?.textContent } })()`,
    8000,
  )
  expect(probe.status === 'synced' && /Conectado/.test(probe.text ?? '') && probe.host === `127.0.0.1:${PORT}`, 'server probe shows Conectado against same origin', JSON.stringify(probe))

  // validation errors first (empty form)
  await page.click({ within: 'document', sel: 'button[role="tab"]', text: 'Crear cuenta' })
  await page.click({ within: 'document', sel: 'form.form-stack button[type="submit"]' })
  const errs = await page.texts({ within: 'document', sel: '.field-error' })
  expect(errs.length === 3, 'client-side validation shows 3 field errors on empty register', errs.join(' / '))

  await page.type({ within: 'document', sel: 'input[autocomplete="name"]' }, S.name)
  await page.type({ within: 'document', sel: 'input[type="email"]' }, S.email)
  await page.type({ within: 'document', sel: '#auth-pass' }, S.password)
  const reg = page.waitResponse('POST', /\/api\/v1\/auth\/register$/)
  await page.click({ within: 'document', sel: 'form.form-stack button[type="submit"]', text: 'Crear cuenta' })
  const r = await reg
  expect(r && r.status < 300, 'POST /auth/register succeeds', `status=${r?.status}`)
  const browserTz = await page.eval(`Intl.DateTimeFormat().resolvedOptions().timeZone`)
  const regTz = parseJson(r?.postData)?.timezone
  expect(regTz === browserTz, 'register request carries the browser timezone', `body.timezone=${regTz}; browser=${browserTz}`)
  await page.waitFor(`!!document.querySelector('.shell .topbar')`, 10_000, 'shell')
  expect(true, 'logged-in shell loads after registration')
  const initials = await page.eval(`document.querySelector('.topbar .avatar')?.textContent.trim()`)
  expect(initials === 'AQ', 'avatar shows user initials', initials)

  await page.reload()
  const persisted = await page.waitFor(`document.querySelector('.shell .topbar') ? 'shell' : document.querySelector('.auth-card') ? 'auth' : null`, 10_000)
  expect(persisted === 'shell', 'session persists across full reload', persisted)
  const me = await api('GET', '/auth/me')
  expect(me.status === 200 && JSON.stringify(me.body).includes(S.email), 'GET /auth/me returns the registered user', `status=${me.status}`)
  S.tz = await settingsTz()

  // logout → wrong password → login
  const lo = page.waitResponse('POST', /\/auth\/logout$/)
  await accountMenu('Salir')
  const lor = await lo
  expect(lor && lor.status < 300, 'POST /auth/logout succeeds', `status=${lor?.status}`)
  await page.waitFor(`!!document.querySelector('.auth-card')`, 8000, 'auth after logout')
  const bad = loginForm(S.email, 'definitely-wrong')
  const br = await (await bad)
  await sleep(300)
  const passErr = await page.eval(`document.querySelector('#err-pass')?.textContent || ''`)
  expect(br?.status === 401 && /incorrectos/.test(passErr), 'wrong password → 401 + inline "Correo o contraseña incorrectos."', `status=${br?.status}; msg=${passErr}`)
  await page.type({ within: 'document', sel: '#auth-pass' }, S.password)
  const ok = page.waitResponse('POST', /\/auth\/login$/)
  await page.click({ within: 'document', sel: 'form.form-stack button[type="submit"]', text: 'Entrar' })
  const okr = await ok
  expect(okr?.status === 200, 'POST /auth/login with correct password → 200', `status=${okr?.status}`)
  await page.waitFor(`!!document.querySelector('.shell .topbar')`, 10_000, 'shell after login')
  expect(true, 'shell loads after email login')
}

/** Creates a client or tag through the header action and its single-field sheet. */
async function createNamed(tabId, addLabel, name, re) {
  await page.click({ within: 'document', sel: `#cat-tab-${tabId}` })
  await page.click({ within: 'document', sel: '.catalog-head button.catalog-add', text: addLabel })
  await page.waitFor(`!!document.querySelector('dialog[open] input.input')`, 3000, `${addLabel} sheet`)
  await page.type({ sel: 'input.input' }, name)
  const w = page.waitResponse('POST', re)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  const r = await w
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000, `${addLabel} sheet closes`)
  return r
}

async function flowCatalog() {
  await go('#/proyectos')
  await page.waitFor(`!!document.querySelector('.catalog')`, 5000)

  // Client
  let r = await createNamed('clients', 'Nuevo cliente', S.client, /\/api\/v1\/clients$/)
  expect(r && r.status < 300, 'POST /clients creates client', `status=${r?.status}`)
  await page.waitFor(`__qa.all({within:'document', sel:'#cat-panel .cat-name', text:${JSON.stringify(S.client)}}).length > 0`, 4000)
  expect(true, 'client row visible in Clientes tab')

  // Project with non-copper (Océano) swatch + client
  await page.click({ within: 'document', sel: '#cat-tab-projects' })
  await page.click({ within: 'document', sel: '.catalog-head button.catalog-add', text: 'Nuevo proyecto' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input.input' }, S.project)
  await page.click({ sel: 'button.swatch[title="Océano"]' })
  const checked = await page.eval(`document.querySelector('dialog[open] button.swatch[title="Océano"]').getAttribute('aria-checked')`)
  expect(checked === 'true', 'swatch radio Océano becomes aria-checked', checked)
  await page.selectByText({ sel: 'select' }, S.client)
  let w = page.waitResponse('POST', /\/api\/v1\/projects$/)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  r = await w
  expect(r && r.status < 300, 'POST /projects creates project', `status=${r?.status}`)
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000, 'project sheet closes')
  const cat = await api('GET', '/catalog')
  const proj = list(cat.body?.projects).find((p) => p.name === S.project)
  const client = list(cat.body?.clients).find((c) => c.name === S.client)
  S.projectId = proj?.id
  S.clientId = client?.id
  expect(!!proj && proj.client_id === client?.id, 'project persisted with client link', JSON.stringify({ color: proj?.color, client_id: proj?.client_id }))
  const hue = proj ? hueOf(proj.color) : -1
  expect(proj && !(hue >= 255 && hue <= 335), 'project colour is non-violet', `${proj?.color} hue=${hue.toFixed(0)}`)

  // Task (inline add inside the project's group)
  await page.click({ within: 'document', sel: '#cat-tab-tasks' })
  await page.type({ within: 'document', sel: `input[placeholder="Nueva tarea en ${S.project}"]` }, S.task)
  w = page.waitResponse('POST', /\/api\/v1\/tasks$/)
  await page.click({ within: 'document', sel: '.task-group form.inline-add button[type="submit"]' })
  r = await w
  expect(r && r.status < 300, 'POST /tasks creates task', `status=${r?.status}`)

  // Tag
  r = await createNamed('tags', 'Nueva etiqueta', S.tag, /\/api\/v1\/tags$/)
  expect(r && r.status < 300, 'POST /tags creates tag', `status=${r?.status}`)

  // Quick activity pinned to Wear
  await page.click({ within: 'document', sel: '#cat-tab-quick_activities' })
  await page.click({ within: 'document', sel: '.catalog-head button.catalog-add', text: 'Nueva actividad' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input[placeholder="Ej.: Revisión de correo"]' }, S.quick)
  await page.type({ sel: 'input[placeholder="Se usa como descripción al iniciar"]' }, S.quickDesc)
  await page.click({ sel: 'button.assign-trigger' })
  await page.waitFor(`document.querySelectorAll('dialog[open]').length === 2`, 3000, 'nested assign sheet')
  await page.click({ sel: 'button.pick-row--task', text: S.task })
  await page.click({ sel: 'button.cw-chip', text: S.tag })
  await page.click({ sel: '.sheet-foot button', text: 'Listo' })
  await page.waitFor(`document.querySelectorAll('dialog[open]').length === 1`, 3000)
  const summary = await page.eval(`document.querySelector('dialog[open] .assign-text')?.textContent`)
  expect(summary?.includes(S.project) && summary.includes(S.task), 'assign picker summary shows project · task', summary)
  await page.click({ sel: 'button.swatch[title="Bosque"]' })
  await page.click({ sel: 'button.icon-choice[aria-label="code"]' })
  await page.click({ sel: 'label.check input[type="checkbox"]' })
  w = page.waitResponse('POST', /\/api\/v1\/quick-activities$/)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  r = await w
  expect(r && r.status < 300, 'POST /quick-activities creates pinned activity', `status=${r?.status}`)
  const cat2 = await api('GET', '/catalog')
  const qa = list(cat2.body?.quick_activities).find((a) => a.name === S.quick)
  S.taskId = list(cat2.body?.tasks).find((t) => t.name === S.task)?.id
  S.tagId = list(cat2.body?.tags).find((t) => t.name === S.tag)?.id
  S.quickId = qa?.id
  expect(qa?.pinned_to_wear === true, 'quick activity persisted with pinned_to_wear: true', JSON.stringify(qa && { pinned_to_wear: qa.pinned_to_wear, icon: qa.icon, color: qa.color }))
  expect(qa?.project_id === S.projectId && qa?.task_id === S.taskId && qa?.tag_ids?.includes(S.tagId), 'quick activity keeps project/task/tag assignment')
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000, 'quick sheet closes')
  const switchOn = await page.eval(`(() => { const row = __qa.all({within:'document', sel:'#cat-panel .cat-row', text:${JSON.stringify(S.quick)}})[0]; return row?.querySelector('input[role="switch"]')?.checked })()`)
  expect(switchOn === true, 'Wear OS switch shows ON in the list')
  const snap = await api('GET', '/wear/snapshot')
  soft(snap.status === 200 && JSON.stringify(snap.body).includes(S.quick), 'GET /wear/snapshot exposes the pinned activity', `status=${snap.status}`)
}

async function timerCard(name) {
  return page.mark({ within: 'document', sel: '.timer-card', text: name })
}
async function cardState(name) {
  return page.eval(`(__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(name)}})[0] || {}).dataset?.state || null`)
}
async function cardClock(name) {
  return page.eval(`__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(name)}})[0]?.querySelector('.timer-clock')?.textContent`)
}

async function flowTimers() {
  await go('#/temporizadores')
  await page.waitFor(`!!document.querySelector('.quickstart--inline')`, 5000)
  // Timer 1 from Quick-Start with project assigned
  await page.type({ within: 'document', sel: '.quickstart--inline input.input--lg' }, S.timer1)
  await page.click({ within: 'document', sel: '.quickstart--inline button.assign-trigger' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.click({ sel: 'button.pick-row', text: S.project })
  await page.click({ sel: '.sheet-foot button', text: 'Listo' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  let w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: '.quickstart--inline button.btn-start' })
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status < 300, 'Quick-Start POST /timers/start (timer 1)', `status=${r?.status}`)
  await sleep(900)
  const alive = await page.eval(`!!document.querySelector('.shell .quickstart')`)
  if (!alive) {
    const errs = consoleErrors.filter((c) => c.flow === flow && c.kind === 'pageerror').map((c) => c.text.split('\n')[0])
    const shape = Object.keys(parseJson(r?.text) ?? {}).join(',')
    expect(false, 'app survives starting a timer (no white screen)', `POST /timers/start → ${r?.status} body keys {${shape}}; React tree unmounted: ${errs.join(' | ')}`)
    await sleep(600)
    await page.reload()
    await sleep(1500)
    const afterReload = await page.eval(`!!document.querySelector('.shell .topbar')`)
    expect(afterReload, 'app recovers after a plain reload (no persistent brick)', afterReload ? '' : 'still a blank page')
    throw new Error('timer start crashed the app; remaining timer checks skipped')
  } else {
    expect(true, 'app survives starting a timer (no white screen)')
    const qsCleared = await page.waitFor(`document.querySelector('.quickstart--inline input.input--lg').value === ''`, 3000).catch(() => false)
    soft(qsCleared, 'quick-start input clears after starting')
  }

  // Timer 2 from a Favoritos tile
  w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: 'button.quick-tile', text: S.quick })
  r = await w
  expect(r?.status < 300, 'quick-activity tile POST /timers/start (timer 2)', `status=${r?.status}; body=${r?.postData ?? ''}`)
  await page.waitFor(`document.querySelectorAll('.timer-card').length === 2`, 5000, '2 timer cards')
  const st = [await cardState(S.timer1), await cardState(S.quickDesc)]
  expect(st[0] === 'running' && st[1] === 'running', 'BOTH timers shown running concurrently in the Deck', st.join(','))
  const tiles = await page.eval(`__qa.all({within:'document', sel:'button.quick-tile', text:${JSON.stringify(S.quick)}})[0]?.dataset.state`)
  expect(tiles === 'running', 'quick tile reflects running state')
  const badge = await page.eval(`document.querySelector('.shell-rail a[href="#/temporizadores"] .nav-badge')?.textContent`)
  expect(badge === '2', 'rail badge counts 2 active timers', badge)
  const totals = await page.eval(`document.querySelector('.deck-summary-totals')?.innerText`)
  soft(!!totals && /Tiempo único/.test(totals) && /Suma/.test(totals), 'deck shows Tiempo único vs Suma totals with 2 timers', totals)

  const timers = list((await api('GET', '/timers')).body, 'timers', 'entries')
  expect(timers.length === 2, 'GET /timers returns 2 active timers', `${timers.length}`)
  S.timer1Id = timers.find((t) => t.description === S.timer1)?.id
  S.timer2Id = timers.find((t) => t.quick_activity_id === S.quickId)?.id
  expect(!!S.timer2Id, 'timer 2 carries quick_activity_id', JSON.stringify(timers.map((t) => ({ d: t.description, q: t.quick_activity_id }))))

  await page.reload()
  await page.waitFor(`document.querySelectorAll('.timer-card').length === 2`, 8000, '2 timers after reload')
  expect(true, 'both timers survive a full page reload')

  // Pause timer 1
  let card = await timerCard(S.timer1)
  w = page.waitResponse('POST', /\/timers\/[^/]+\/pause$/)
  await page.click({ within: page.sel(card), sel: 'button', text: 'Pausar' })
  r = await w
  expect(r?.status === 200, 'POST /timers/:id/pause → 200', `status=${r?.status}`)
  await page.waitFor(`(__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.timer1)}})[0]||{}).dataset?.state === 'paused'`, 3000)
  const c1a = await cardClock(S.timer1)
  const c2a = await cardClock(S.quickDesc)
  await sleep(2200)
  const c1b = await cardClock(S.timer1)
  const c2b = await cardClock(S.quickDesc)
  expect((await cardState(S.timer1)) === 'paused' && (await cardState(S.quickDesc)) === 'running', 'timer 1 paused while timer 2 keeps running')
  expect(c1a === c1b, 'paused clock is frozen', `${c1a} → ${c1b}`)
  expect(c2a !== c2b, 'running clock keeps ticking', `${c2a} → ${c2b}`)
  const dock = await page.eval(`!!document.querySelector('.live-dock')`)
  rec('INFO', 'live dock absent on Deck route (by design)', `present=${dock}`)

  // Resume
  card = await timerCard(S.timer1)
  w = page.waitResponse('POST', /\/timers\/[^/]+\/resume$/)
  await page.click({ within: page.sel(card), sel: 'button', text: 'Reanudar' })
  r = await w
  expect(r?.status === 200, 'POST /timers/:id/resume → 200', `status=${r?.status}`)
  await page.waitFor(`(__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.timer1)}})[0]||{}).dataset?.state === 'running'`, 3000)
  const t1 = (await api('GET', `/entries/${S.timer1Id}`)).body
  expect((t1?.segments ?? []).length === 2, 'resumed timer has 2 segments server-side', `${t1?.segments?.length}`)

  // Stop + Undo
  await sleep(1100)
  card = await timerCard(S.timer1)
  w = page.waitResponse('POST', /\/timers\/[^/]+\/stop$/)
  await page.click({ within: page.sel(card), sel: 'button', text: 'Detener' })
  r = await w
  expect(r?.status === 200, 'POST /timers/:id/stop → 200', `status=${r?.status}`)
  await page.waitFor(`!!document.querySelector('.snackbar .snackbar-action')`, 3000, 'undo snackbar')
  const snackText = await page.eval(`document.querySelector('.snackbar')?.innerText`)
  rec('INFO', 'stop snackbar', snackText?.replace(/\n/g, ' '))
  const undo = page.waitResponse('POST', /\/timers\/[^/]+\/resume$/)
  const t0 = Date.now()
  await page.click({ within: 'document', sel: '.snackbar .snackbar-action', text: 'Deshacer' })
  const ur = await undo
  if (ur) ur.text = await page.body(ur.requestId)
  await sleep(800)
  const back = await page.eval(`__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.timer1)}}).length`)
  const after = (await api('GET', `/entries/${S.timer1Id}`)).body
  const undoSnacks = (await page.snacksSince(t0)).map((s) => `${s.tone}: ${s.text}`)
  S.undo = { status: ur?.status, response: ur?.text, timerBack: back, state: after?.state, snacks: undoSnacks }
  if (ur?.status === 200 && back === 1) expect(true, 'Deshacer (undo stop) reopens the stopped timer', `state=${after?.state}`)
  else
    expect(false, 'Deshacer (undo stop) reopens the stopped timer', `POST /timers/${S.timer1Id}/resume → ${ur?.status} ${ur?.text ?? ''}; timer card back=${back}; server state=${after?.state}; snacks=${undoSnacks.join(' | ')}`)

  // Stop everything
  for (let i = 0; i < 4; i++) {
    const n = await page.eval(`document.querySelectorAll('.timer-card').length`)
    if (!n) break
    const id = await page.mark({ within: 'document', sel: '.timer-card' })
    const sw = page.waitResponse('POST', /\/timers\/[^/]+\/stop$/)
    await page.click({ within: page.sel(id), sel: 'button', text: 'Detener' })
    const sr = await sw
    expect(sr?.status === 200, `stop remaining timer #${i + 1}`, `status=${sr?.status}`)
    await sleep(500)
  }
  const left = list((await api('GET', '/timers')).body, 'timers', 'entries')
  expect(left.length === 0, 'no active timers remain server-side', `${left.length}`)
  const todayRows = await page.count({ within: 'document', sel: '.deck-today .today-row' })
  expect(todayRows >= 2, '"Hoy" list shows stopped entries', `${todayRows}`)
  await page.eval(`document.querySelector('.snackbar-close')?.click()`)
}

/**
 * Registro modality of the Deck quick-start: one entry typed through the Manual
 * fields and one set through the circular dial (keyboard + real pointer drag).
 * Both must be stored with exactly the times the UI showed.
 */
async function flowRegister() {
  S.tz = await settingsTz()
  await go('#/temporizadores')
  const qs = '.quickstart--inline'
  await page.waitFor(`!!document.querySelector('${qs}')`, 5000)
  const intervalToggle = (label) => page.click({ within: 'document', sel: `${qs} [aria-label="Presentación del intervalo"] button`, text: label })
  const readManual = () => page.eval(`[...document.querySelectorAll('${qs} input[type="datetime-local"]')].map(i => i.value)`)
  const submitLogged = async (what) => {
    const w = page.waitResponse('POST', /\/api\/v1\/entries$/)
    await page.click({ within: 'document', sel: `${qs} button.btn-start`, text: 'Registrar' })
    const r = await w
    if (r) r.text = await page.body(r.requestId)
    expect(r?.status === 201 || r?.status === 200, `${what}: Registrar → POST /entries`, `status=${r?.status} ${r && r.status >= 300 ? r.text : ''}`)
    return { r, created: parseJson(r?.text), body: parseJson(r?.postData) }
  }

  // --- Manual -------------------------------------------------------------
  await page.type({ within: 'document', sel: `${qs} input.input--lg` }, S.manualDesc)
  await page.click({ within: 'document', sel: `${qs} .quickstart-modality button`, text: 'Registro' })
  await page.waitFor(`!!document.querySelector('${qs} .cw-dial-field')`, 3000, 'interval field')
  const label = await page.eval(`document.querySelector('${qs} .cw-dial-field__head .field-label')?.textContent`)
  expect(label === 'Intervalo registrado', 'Registro modality shows the logged-interval field', label)
  const submitText = await page.eval(`document.querySelector('${qs} button.btn-start')?.innerText`)
  expect(/Registrar/.test(submitText ?? ''), 'primary action becomes Registrar', submitText)
  await intervalToggle('Manual')
  await page.waitFor(`document.querySelectorAll('${qs} input[type="datetime-local"]').length === 2`, 3000, 'manual inputs')
  const q = 15 * 60_000
  let mS = Math.floor((Date.now() - 30 * 3600_000) / q) * q
  // Keep both entries (and the dial's +2h shift) inside one civil day: dial values are day-relative.
  if (Number(wall(mS, S.tz).slice(11, 13)) >= 19) mS -= 8 * 3600_000
  const mE = mS + 45 * 60_000
  await page.setValue({ within: 'document', sel: `${qs} input[type="datetime-local"]`, nth: 0 }, wall(mS, S.tz))
  await page.setValue({ within: 'document', sel: `${qs} input[type="datetime-local"]`, nth: 1 }, wall(mE, S.tz))
  await sleep(150)
  const dur = await page.eval(`document.querySelector('${qs} .cw-dial-manual__summary strong')?.textContent`)
  soft(/45/.test(dur ?? '') && !/h/.test((dur ?? '').replace(/min/g, '')), 'Manual summary shows a 45 min duration', dur)
  const m = await submitLogged('Manual')
  expect(
    m.created?.kind === 'logged' && m.created?.description === S.manualDesc && Date.parse(m.created?.start_time) === mS && Date.parse(m.created?.end_time) === mE,
    'Manual: entry stored with exact kind/start/end',
    JSON.stringify({ kind: m.created?.kind, d: m.created?.description, start: m.created?.start_time, end: m.created?.end_time, want: [new Date(mS).toISOString(), new Date(mE).toISOString()] }),
  )
  S.manualId = m.created?.id
  const ms = S.manualId ? (await api('GET', `/entries/${S.manualId}`)).body : null
  expect(ms && Date.parse(ms.start_time) === mS && Date.parse(ms.end_time) === mE && ms.state === 'completed', 'Manual: GET /entries/:id returns the same completed interval', JSON.stringify(ms && { s: ms.start_time, e: ms.end_time, state: ms.state }))
  const cleared = await page.waitFor(`document.querySelector('${qs} input.input--lg').value === ''`, 3000).catch(() => false)
  soft(cleared, 'description clears after Registrar')

  // --- Dial (Reloj visual) -------------------------------------------------
  await page.type({ within: 'document', sel: `${qs} input.input--lg` }, S.dialDesc)
  const [s0, e0] = await readManual()
  await intervalToggle('Reloj visual')
  await page.waitFor(`document.querySelectorAll('${qs} .cw-dial__handle[role="slider"]').length === 2`, 3000, 'dial handles')
  const hStart = `${qs} .cw-dial__handle[data-end="start"]`
  const hEnd = `${qs} .cw-dial__handle[data-end="end"]`
  const perTurn = await page.eval(`(__qa.all({within:'document', sel:'${qs} [aria-label="Escala del reloj"] button[aria-pressed="true"]'})[0]?.innerText || '').includes('12') ? 720 : 1440`)
  const v = async (sel) => page.eval(`Number(document.querySelector(${JSON.stringify(sel)})?.getAttribute('aria-valuenow'))`)
  const [vs0, ve0] = [await v(hStart), await v(hEnd)]
  // Keyboard: shift the whole window 2 h later (Fin first so Inicio has room), then Inicio +15 min.
  await page.eval(`document.querySelector(${JSON.stringify(hEnd)}).focus()`)
  await page.key('PageUp')
  await page.key('PageUp')
  await page.eval(`document.querySelector(${JSON.stringify(hStart)}).focus()`)
  await page.key('PageUp')
  await page.key('PageUp')
  for (let i = 0; i < 3; i++) await page.key('ArrowUp', { shift: true })
  const [vs1, ve1] = [await v(hStart), await v(hEnd)]
  expect(vs1 - vs0 === 135 && ve1 - ve0 === 120, 'dial keyboard: PageUp ×2 and Shift+↑ ×3 move the handles by exact minutes', `Δstart=${vs1 - vs0} (want 135) Δend=${ve1 - ve0} (want 120)`)
  // Pointer: drag Fin clockwise by 20 minutes of arc.
  await page.eval(`document.querySelector(${JSON.stringify(hEnd)}).focus()`)
  const g = await dialHandleGeom(hEnd)
  const degPerMin = 360 / perTurn
  await arcDrag(g.cx, g.cy, g.radius, g.deg, g.deg + 20 * degPerMin)
  const ve2 = await v(hEnd)
  const dDrag = ve2 - ve1
  const gAfter = await dialHandleGeom(hEnd, false)
  expect(Math.abs(dDrag - 20) <= 5 && dDrag % 5 === 0, 'dial pointer drag moves Fin ≈ +20 min on 5-min steps', `Δ=${dDrag} min (perTurn=${perTurn}, radius=${g.radius.toFixed(0)}px, stage moved ${((gAfter?.svgTop ?? 0) - g.svgTop).toFixed(1)}px)`)
  const centre = await page.eval(`document.querySelector('${qs} .cw-dial__duration')?.textContent?.replace(/\\s+/g, ' ')`)
  const wantMin = ve2 - vs1
  soft(new RegExp(`^${Math.floor(wantMin / 60)}\\s*h\\s*${String(wantMin % 60).padStart(2, '0')}\\s*min$`).test(centre ?? ''), 'dial centre shows the dragged duration', `${centre} vs ${wantMin} min`)
  // Same draft seen through Manual: the dial wrote real wall times.
  await intervalToggle('Manual')
  await page.waitFor(`document.querySelectorAll('${qs} input[type="datetime-local"]').length === 2`, 3000)
  const [s1, e1] = await readManual()
  const civil = (x) => Date.parse(`${x}:00Z`)
  const dS = (civil(s1) - civil(s0)) / 60_000
  const dE = (civil(e1) - civil(e0)) / 60_000
  expect(dS === vs1 - vs0 && dE === ve2 - ve0, 'Manual fields mirror the dial edits', `start ${s0}→${s1} (Δ${dS}) end ${e0}→${e1} (Δ${dE})`)
  await intervalToggle('Reloj visual')
  await page.waitFor(`!!document.querySelector(${JSON.stringify(hEnd)})`, 3000)
  const d = await submitLogged('Dial')
  const okTimes = !!d.created && wall(Date.parse(d.created.start_time), S.tz) === s1 && wall(Date.parse(d.created.end_time), S.tz) === e1
  expect(okTimes && d.created.kind === 'logged' && d.created.description === S.dialDesc, 'Dial: entry stored with the exact times the dial showed', JSON.stringify({ stored: d.created && [wall(Date.parse(d.created.start_time), S.tz), wall(Date.parse(d.created.end_time), S.tz)], shown: [s1, e1], kind: d.created?.kind }))
  S.dialId = d.created?.id
  const ds = S.dialId ? (await api('GET', `/entries/${S.dialId}`)).body : null
  expect(ds && ds.start_time === d.created.start_time && ds.end_time === d.created.end_time, 'Dial: GET /entries/:id agrees with the create response', JSON.stringify(ds && { s: ds.start_time, e: ds.end_time }))
  soft((Date.parse(ds?.end_time) - Date.parse(ds?.start_time)) / 60_000 < 60, 'dial entry stays under 60 min (keeps the deep-focus report check meaningful)')
  // Leave the quick-start in live mode for later flows.
  await page.click({ within: 'document', sel: `${qs} .quickstart-modality button`, text: 'En vivo' })
}

async function calBlock(text) {
  return page.mark({ within: 'document', sel: '.cal-block', text }, 5000)
}

async function flowCalendar() {
  S.tz = await settingsTz()
  const browserTz = await page.eval(`Intl.DateTimeFormat().resolvedOptions().timeZone`)
  expect(S.tz === browserTz, 'new account timezone defaults to the browser timezone', `settings.timezone=${S.tz}; browser=${browserTz}`)
  await go('#/calendario')
  await page.waitFor(`!!document.querySelector('.calendar')`, 5000)

  for (const [id, probe] of [
    ['week', `!!document.querySelector('.cal-grid') && !document.querySelector('.cal-grid[data-split]')`],
    ['split', `!!document.querySelector('.cal-grid[data-split="true"] .cal-lane[data-lane="planned"]')`],
    ['list', `!!document.querySelector('.agenda, .calendar .empty-state')`],
    ['timesheet', `!!document.querySelector('table.timesheet')`],
  ]) {
    await page.click({ within: 'document', sel: `#cal-tab-${id}` })
    const ok = await page.waitFor(probe, 3000).catch(() => false)
    const sel = await page.eval(`document.querySelector('#cal-tab-${id}').getAttribute('aria-selected')`)
    expect(ok && sel === 'true', `calendar mode "${id}" renders`, `aria-selected=${sel}`)
  }

  // Create planned + logged blocks via the editor (times relative to now, today), Manual fields.
  const now = Date.now()
  const q = 15 * 60_000
  const base = Math.floor((now - 6 * 3600_000) / q) * q
  S.planStart = base
  S.planEnd = base + 3600_000
  S.logStart = base + 3600_000
  S.logEnd = base + 2.5 * 3600_000
  const create = async (kind, desc, s, e) => {
    await page.click({ within: 'document', sel: '.calendar .page-head button', text: 'Nuevo registro' })
    await page.waitFor(`!!document.querySelector('dialog[open] form.editor')`, 3000)
    await page.type({ sel: 'input[placeholder="¿En qué trabajaste?"]' }, desc)
    await page.click({ sel: 'button.assign-trigger' })
    await page.waitFor(`document.querySelectorAll('dialog[open]').length === 2`, 3000)
    await page.click({ sel: kind === 'logged' ? 'button.pick-row--task' : 'button.pick-row', text: kind === 'logged' ? S.task : S.project })
    if (kind === 'logged') await page.click({ sel: 'button.cw-chip', text: S.tag })
    await page.click({ sel: '.sheet-foot button', text: 'Listo' })
    await page.waitFor(`document.querySelectorAll('dialog[open]').length === 1`, 3000)
    await page.click({ sel: '[aria-label="Tipo de registro"] button', text: kind === 'planned' ? 'Planificado' : 'Registrado' })
    if (!(await page.eval(`document.querySelectorAll('dialog[open] input[type="datetime-local"]').length === 2`)))
      await page.click({ sel: '[aria-label="Presentación del intervalo"] button', text: 'Manual' })
    await page.waitFor(`document.querySelectorAll('dialog[open] input[type="datetime-local"]').length === 2`, 3000, 'manual interval inputs')
    await page.setValue({ sel: 'input[type="datetime-local"]', nth: 0 }, wall(s, S.tz))
    await page.setValue({ sel: 'input[type="datetime-local"]', nth: 1 }, wall(e, S.tz))
    const w = page.waitResponse('POST', /\/api\/v1\/entries$/)
    await page.click({ sel: '.editor-actions button[type="submit"]' })
    const r = await w
    if (r) r.text = await page.body(r.requestId)
    const created = parseJson(r?.text)
    expect(r?.status === 201 || r?.status === 200, `POST /entries creates ${kind} block`, `status=${r?.status}`)
    expect(created?.kind === kind && Date.parse(created?.start_time) === s && Date.parse(created?.end_time) === e, `${kind} block persisted with exact kind/start/end`, JSON.stringify({ kind: created?.kind, start: created?.start_time, end: created?.end_time }))
    await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
    return created?.id
  }
  S.planId = await create('planned', S.plan, S.planStart, S.planEnd)
  S.logId = await create('logged', S.logged, S.logStart, S.logEnd)

  // List + timesheet reflect them
  await page.click({ within: 'document', sel: '#cal-tab-list' })
  const listRows = await page.texts({ within: 'document', sel: '.agenda .entry-row' })
  expect(listRows.some((t) => t.includes(S.plan)) && listRows.some((t) => t.includes(S.logged)), 'Lista view shows both new blocks')
  await page.click({ within: 'document', sel: '#cal-tab-timesheet' })
  const planned = await page.eval(`document.querySelector('table.timesheet tr.planned-row td:last-child')?.textContent`)
  const tsRow = await page.texts({ within: 'document', sel: 'table.timesheet tbody tr', text: S.project })
  soft(planned && planned !== '—', 'Hoja de horas shows planned (no suma) total', planned)
  soft(tsRow.length > 0, 'Hoja de horas has a row for the project', tsRow.join(' | '))
  await page.click({ within: 'document', sel: '#cal-tab-split' })
  const lanes = await page.eval(`({ plan: __qa.all({within:'document', sel:'.cal-lane[data-lane="planned"] .cal-block', text:${JSON.stringify(S.plan)}}).length, real: __qa.all({within:'document', sel:'.cal-lane[data-lane="logged"] .cal-block', text:${JSON.stringify(S.logged)}}).length })`)
  expect(lanes.plan === 1 && lanes.real === 1, 'Plan y real puts planned in Plan lane and logged in Real lane', JSON.stringify(lanes))
  await page.click({ within: 'document', sel: '#cal-tab-week' })
  await page.waitFor(`!!document.querySelector('.cal-grid:not([data-split])')`, 3000)

  // Click block → editor; edit description + Markdown notes; upload PNG
  const openBlockEditor = async (text) => {
    const b = await calBlock(text)
    const cc = await page.center(b)
    await page.mouse('mouseMoved', cc.x, cc.y)
    await page.mouse('mousePressed', cc.x, cc.y, 1)
    await page.mouse('mouseReleased', cc.x, cc.y)
    await page.waitFor(`!!document.querySelector('dialog[open] form.editor')`, 3000, 'editor from block click')
  }
  const editTexts = async () => {
    await page.type({ sel: 'input[placeholder="¿En qué trabajaste?"]' }, S.loggedEdited)
    await page.type({ sel: 'textarea' }, S.notes)
  }
  await openBlockEditor(S.logged)
  expect(true, 'clicking a calendar block opens the editor sheet')
  const pill = await page.eval(`document.querySelector('dialog[open] .state-pill')?.innerText`)
  soft(/Registrado/.test(pill ?? ''), 'editor status pill says Registrado', pill)
  await editTexts()
  await page.click({ sel: '.mini-tabs button', text: 'Vista previa' })
  const md = await page.eval(`(() => { const m = document.querySelector('dialog[open] .markdown'); return m && { strong: m.querySelector('strong')?.textContent, h: !!m.querySelector('h1,h2,h3,h4'), a: m.querySelector('a')?.getAttribute('href'), code: !!m.querySelector('code'), li: m.querySelectorAll('li').length } })()`)
  expect(md?.strong === 'negrita' && md.a === 'https://example.com' && md.li === 2, 'Markdown preview renders bold, link and list', JSON.stringify(md))
  soft(md?.h && md?.code, 'Markdown preview renders heading + inline code', JSON.stringify(md))
  await page.click({ sel: '.mini-tabs button', text: 'Escribir' })
  const up = page.waitResponse('POST', /\/entries\/[^/]+\/attachments$/, 15_000)
  await page.setFiles({ sel: 'input[type="file"]' }, [S.png])
  const ur = await up
  if (ur) ur.text = await page.body(ur.requestId)
  expect(ur && ur.status < 300, 'PNG attachment upload POST /entries/:id/attachments', `status=${ur?.status}`)
  await sleep(900)
  const survived = await page.eval(`!!document.querySelector('.shell .topbar') && !!document.querySelector('dialog[open] form.editor')`)
  expect(survived, 'editor survives a successful attachment upload (no white screen / error boundary)', survived ? '' : consoleErrors.filter((x) => x.flow === flow && x.kind === 'pageerror').map((x) => x.text.split('\n')[0]).join(' | '))
  const kept = await page.eval(`({ d: document.querySelector('dialog[open] input[placeholder="¿En qué trabajaste?"]')?.value, n: document.querySelector('dialog[open] textarea')?.value })`)
  expect(kept.d === S.loggedEdited && kept.n === S.notes, 'unsaved description and notes survive the upload re-render', JSON.stringify(kept))
  await page.waitFor(`__qa.all({sel:'.att-item:not(.att-item--upload) .att-name', text:'qa-attachment.png'}).length === 1`, 8000, 'attachment row')
  const thumb = await page.waitFor(`(() => { const i = document.querySelector('dialog[open] .att-thumb-img'); return i && i.complete && i.naturalWidth > 0 && i.naturalWidth })()`, 5000).catch(() => 0)
  expect(thumb === 24, 'attachment thumbnail renders real PNG pixels', `naturalWidth=${thumb}`)
  let blk, c
  let w = page.waitResponse('PATCH', /\/api\/v1\/entries\/[^/]+$/)
  await page.click({ sel: '.editor-actions button[type="submit"]' })
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'Guardar → PATCH /entries/:id 200', `status=${r?.status} ${r?.status !== 200 ? r?.text : ''}`)
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)

  // Reload → persisted
  await page.reload()
  await page.waitFor(`!!document.querySelector('.cal-grid')`, 8000)
  blk = await calBlock(S.loggedEdited)
  expect(!!blk, 'edited description visible on calendar after reload')
  c = await page.center(blk)
  await page.mouse('mouseMoved', c.x, c.y)
  await page.mouse('mousePressed', c.x, c.y, 1)
  await page.mouse('mouseReleased', c.x, c.y)
  await page.waitFor(`!!document.querySelector('dialog[open] form.editor')`, 3000)
  const persisted = await page.eval(`({ d: document.querySelector('dialog[open] input[placeholder="¿En qué trabajaste?"]').value, n: document.querySelector('dialog[open] textarea').value, att: [...document.querySelectorAll('dialog[open] .att-name')].map(e => e.textContent) })`)
  expect(persisted.d === S.loggedEdited && persisted.n === S.notes && persisted.att.includes('qa-attachment.png'), 'description, notes and attachment persist across reload', JSON.stringify(persisted))
  const srv = (await api('GET', `/entries/${S.logId}`)).body
  expect(srv?.notes === S.notes && (srv?.attachments ?? []).some((a) => (a.filename ?? a.name) === 'qa-attachment.png'), 'server entry has notes + attachment metadata')
  await page.click({ sel: '.editor-actions button', text: 'Cancelar' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)

  // Pointer drag (move +1h at the selected px/h)
  const zoom = await page.eval(`Number(document.querySelector('.cal-opts [aria-pressed="true"][aria-label$="por hora"]')?.getAttribute('aria-label')?.split(' ')[0] || 64)`)
  blk = await calBlock(S.loggedEdited)
  c = await page.center(blk)
  const before = (await api('GET', `/entries/${S.logId}`)).body
  w = page.waitResponse('PATCH', /\/api\/v1\/entries\/[^/]+$/)
  await page.mouse('mouseMoved', c.x, c.y)
  await page.mouse('mousePressed', c.x, c.y, 1)
  for (let i = 1; i <= 8; i++) await page.mouse('mouseMoved', c.x, c.y + (zoom * i) / 8, 1)
  await page.mouse('mouseReleased', c.x, c.y + zoom)
  r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'drag-move → PATCH /entries/:id 200 (no 400/409/422)', `status=${r?.status} req=${r?.postData} ${r?.status !== 200 ? r?.text : ''}`)
  await sleep(300)
  let afterE = (await api('GET', `/entries/${S.logId}`)).body
  const dS = (Date.parse(afterE.start_time) - Date.parse(before.start_time)) / 60_000
  const dE = (Date.parse(afterE.end_time) - Date.parse(before.end_time)) / 60_000
  expect(dS === 60 && dE === 60, 'drag moved block by exactly +60 min (duration preserved)', `Δstart=${dS}m Δend=${dE}m`)
  const dlg = await page.eval(`!!document.querySelector('dialog[open]')`)
  soft(!dlg, 'drag does not also open the editor', `dialogOpen=${dlg}`)
  if (dlg) await closeTopDialog()

  // Pointer resize bottom edge +30 min
  blk = await calBlock(S.loggedEdited)
  const h = await page.eval(`(() => { const b = document.querySelector('[data-qa="${blk}"]'); b.scrollIntoView({block:'center'}); const hd = b.querySelector('.cal-handle--bottom'); const r = hd.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, hh: r.height } })()`)
  w = page.waitResponse('PATCH', /\/api\/v1\/entries\/[^/]+$/)
  await page.mouse('mouseMoved', h.x, h.y)
  await page.mouse('mousePressed', h.x, h.y, 1)
  for (let i = 1; i <= 6; i++) await page.mouse('mouseMoved', h.x, h.y + (zoom / 2) * (i / 6), 1)
  await page.mouse('mouseReleased', h.x, h.y + zoom / 2)
  r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'resize bottom edge → PATCH /entries/:id 200', `status=${r?.status} req=${r?.postData} ${r?.status !== 200 ? r?.text : ''}`)
  await sleep(300)
  const afterR = (await api('GET', `/entries/${S.logId}`)).body
  const rS = (Date.parse(afterR.start_time) - Date.parse(afterE.start_time)) / 60_000
  const rE = (Date.parse(afterR.end_time) - Date.parse(afterE.end_time)) / 60_000
  expect(rS === 0 && rE === 30, 'resize extended end by +30 min, start unchanged', `Δstart=${rS}m Δend=${rE}m; handle height=${h.hh}px`)
  soft(h.hh >= 6, 'resize handle has a grabbable height (>= 6px)', `${h.hh}px`)
  if (await page.eval(`!!document.querySelector('dialog[open]')`)) await closeTopDialog()

  // Keyboard move of planned block: Space, ↓, ↓, Enter (+30 min)
  const pBefore = (await api('GET', `/entries/${S.planId}`)).body
  blk = await calBlock(S.plan)
  await page.eval(`document.querySelector('[data-qa="${blk}"]').focus()`)
  await page.key(' ')
  const grabbed = await page.eval(`document.querySelector('[data-qa="${blk}"]')?.getAttribute('aria-grabbed')`)
  expect(grabbed === 'true', 'Space grabs block (aria-grabbed=true)', grabbed)
  await page.key('ArrowDown')
  await page.key('ArrowDown')
  const live = await page.eval(`document.querySelector('.cal-grid p[aria-live="assertive"]')?.textContent`)
  soft(!!live, 'keyboard move announces new interval via aria-live', live)
  w = page.waitResponse('PATCH', /\/api\/v1\/entries\/[^/]+$/)
  await page.key('Enter')
  r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'keyboard move (Space/↓↓/Enter) → PATCH 200', `status=${r?.status} ${r?.status !== 200 ? r?.text : ''}`)
  await sleep(300)
  const pAfter = (await api('GET', `/entries/${S.planId}`)).body
  const kS = (Date.parse(pAfter.start_time) - Date.parse(pBefore.start_time)) / 60_000
  expect(kS === 30 && pAfter.kind === 'planned', 'keyboard move shifted planned block +30 min and kept kind', `Δ=${kS}m kind=${pAfter.kind}`)
  const opened = await page.eval(`!!document.querySelector('dialog[open]')`)
  soft(!opened, 'Enter-to-commit does not also open the editor', `dialogOpen=${opened}`)
  if (opened) await closeTopDialog()

  // Keyboard resize: Space, Shift+↓, Enter (+15 min end)
  blk = await calBlock(S.plan)
  await page.eval(`document.querySelector('[data-qa="${blk}"]').focus()`)
  await page.key(' ')
  await page.key('ArrowDown', { shift: true })
  w = page.waitResponse('PATCH', /\/api\/v1\/entries\/[^/]+$/)
  await page.key('Enter')
  r = await w
  await sleep(300)
  const pAfter2 = (await api('GET', `/entries/${S.planId}`)).body
  const kE = (Date.parse(pAfter2.end_time) - Date.parse(pAfter.end_time)) / 60_000
  const kS2 = (Date.parse(pAfter2.start_time) - Date.parse(pAfter.start_time)) / 60_000
  expect(r?.status === 200 && kE === 15 && kS2 === 0, 'keyboard resize (Shift+↓) extends end +15 min', `status=${r?.status} Δstart=${kS2} Δend=${kE}`)
  if (await page.eval(`!!document.querySelector('dialog[open]')`)) await closeTopDialog()

  // Escape cancels a keyboard grab without PATCH
  blk = await calBlock(S.plan)
  await page.eval(`document.querySelector('[data-qa="${blk}"]').focus()`)
  const n0 = apiLog.filter((x) => x.method === 'PATCH').length
  await page.key(' ')
  await page.key('ArrowDown')
  await page.key('Escape')
  await sleep(500)
  const n1 = apiLog.filter((x) => x.method === 'PATCH').length
  const dlgOpen = await page.eval(`!!document.querySelector('dialog[open]')`)
  expect(n1 === n0 && !dlgOpen, 'Escape cancels keyboard grab with no PATCH', `patches ${n0}→${n1}`)
}

/** Picks the Bitácora project scope through its picker sheet ('Todo' for null). */
async function journalScope(name) {
  await page.click({ within: 'document', sel: '.journal-project-btn' })
  await page.waitFor(`!!document.querySelector('dialog[open] .journal-pick')`, 3000, 'journal project picker')
  await page.click({ sel: '.journal-pick button.pick-row', text: name })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000, 'picker closes')
}

/**
 * Planned blocks in the project Bitácora: explicit include_planned request,
 * distinct outlined rendering with a «Planificado» label, separate totals,
 * the «Próximamente» group (collapsed when long), the shared editor, search,
 * task filter and the remembered «Filtros» switch. Future blocks are created
 * through the API as fixtures and removed again at the end.
 */
async function journalPlanned(r, titles) {
  const pid = (r?.url ?? '').match(/\/projects\/([^/?]+)\/journal/)?.[1]
  expect(/[?&]include_planned=true\b/.test(r?.url ?? ''), 'project journal request sends include_planned=true', r?.url?.replace(BASE, ''))
  expect(titles.includes(S.plan), 'planned block appears in project journal', titles.join(' | '))
  const look = (title) =>
    page.eval(`(() => {
      const li = __qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(title)}})[0]
      if (!li) return null
      const tx = (el) => el ? [...el.childNodes].filter(n => !(n.nodeType === 1 && n.classList.contains('cw-icon'))).map(n => n.textContent).join('').replace(/\\s+/g, ' ').trim() : null
      const cs = getComputedStyle(li)
      return { kind: li.dataset.kind, pill: tx(li.querySelector('.journal-planned-pill')), icon: li.querySelector('.journal-planned-pill .cw-icon')?.textContent ?? null, bg: cs.backgroundColor, border: cs.borderTopStyle + '/' + cs.borderInlineStartStyle }
    })()`)
  const p = await look(S.plan)
  expect(p?.kind === 'planned' && p?.pill === 'Planificado' && p?.icon === 'event', 'planned entry carries the event icon and «Planificado» label', JSON.stringify(p))
  expect(p?.border === 'dashed/dashed' && /rgba\(0, 0, 0, 0\)|transparent/.test(p?.bg ?? ''), 'planned entry is outlined (dashed, unfilled), not told apart by colour alone', JSON.stringify(p))
  const l = await look(S.loggedEdited)
  expect(l?.kind === 'logged' && l?.pill === null && l?.border.startsWith('none') && !/rgba\(0, 0, 0, 0\)/.test(l?.bg ?? ''), 'logged entry stays filled with a solid stripe and no planned label', JSON.stringify(l))

  // Server totals: planned time is reported apart and never counted as done.
  const plain = (await api('GET', `/projects/${pid}/journal`)).body
  const both = (await api('GET', `/projects/${pid}/journal?include_planned=true`)).body
  const plannedSum = (both?.days ?? []).flatMap((d) => d.entries).filter((e) => e.kind === 'planned').reduce((a, e) => a + Math.floor((Date.parse(e.end_time) - Date.parse(e.start_time)) / 1000), 0)
  expect(both?.total_seconds === plain?.total_seconds && both?.entry_count === plain?.entry_count, 'include_planned keeps logged total_seconds and entry_count unchanged', `plain=${plain?.total_seconds}s/${plain?.entry_count} with=${both?.total_seconds}s/${both?.entry_count}`)
  expect(both?.planned_count >= 1 && both?.planned_seconds === plannedSum && plain?.planned_seconds === 0, 'planned time reported separately (planned_seconds)', `planned=${both?.planned_seconds}s (${both?.planned_count}) sum=${plannedSum}s default=${plain?.planned_seconds}`)

  // Future blocks (fixtures): soonest first, collapsed past two, recent work stays first in the timeline.
  const day = 86400_000
  const mk = async (desc, d, extra = {}) => {
    const s = Math.floor((Date.now() + d * day) / 900_000) * 900_000
    const res = await api('POST', '/entries', { description: desc, project_id: pid, kind: 'planned', start_time: new Date(s).toISOString(), end_time: new Date(s + 3600_000).toISOString(), ...extra })
    return res.body?.id
  }
  const taskId = both?.days?.flatMap((d) => d.entries).find((e) => e.task_id)?.task_id
  const fut = [await mk('QA Plan futuro A', 1, { task_id: taskId }), await mk('QA Plan futuro B', 2), await mk('QA Plan futuro C', 3)]
  expect(fut.every(Boolean), 'three future planned blocks created (fixtures)', JSON.stringify(fut))
  await go('#/calendario')
  await go('#/bitacora')
  await page.waitFor(`__qa.all({within:'document', sel:'.journal-upcoming .journal-entry-title', text:'QA Plan futuro A'}).length > 0`, 6000, 'upcoming group').catch(() => false)
  const up = await page.eval(`(() => {
    const sec = document.querySelector('.journal-upcoming'), days = document.querySelector('.journal-days')
    const t = sec ? [...sec.querySelectorAll('.journal-entry-title')].map(e => e.textContent) : []
    const btn = sec?.querySelector('.journal-upcoming-toggle')
    const tx = (el) => el ? [...el.childNodes].filter(n => !(n.nodeType === 1 && n.classList.contains('cw-icon'))).map(n => n.textContent).join('').replace(/\\s+/g, ' ').trim() : null
    return { t, before: !!(sec && days && (sec.compareDocumentPosition(days) & Node.DOCUMENT_POSITION_FOLLOWING)), btn: tx(btn), exp: btn?.getAttribute('aria-expanded'), sum: sec?.querySelector('.journal-upcoming-sum')?.textContent.replace(/\\s+/g, ' '), firstDay: [...(days?.querySelector('.journal-day')?.querySelectorAll('.journal-entry-title') ?? [])].map(e => e.textContent), inTimeline: [...(days?.querySelectorAll('.journal-entry-title') ?? [])].some(e => e.textContent.startsWith('QA Plan futuro')) }
  })()`)
  expect(up?.before && up.t.join('|') === 'QA Plan futuro A|QA Plan futuro B' && up.btn === 'Ver 1 más' && up.exp === 'false', '«Próximamente» sits above the timeline, soonest first, collapsed to two', JSON.stringify(up))
  expect(!up?.inTimeline && up?.firstDay?.includes(S.loggedEdited), 'future blocks stay out of the day timeline; today\'s work leads it', JSON.stringify(up?.firstDay))
  expect(/planificado en 3 bloques · no suma al tiempo registrado/.test(up?.sum ?? ''), 'upcoming group shows its planned total, labelled as not counted', up?.sum)
  await page.click({ within: 'document', sel: '.journal-upcoming-toggle' })
  const up2 = await page.eval(`({ t: [...document.querySelectorAll('.journal-upcoming .journal-entry-title')].map(e => e.textContent), exp: document.querySelector('.journal-upcoming-toggle')?.getAttribute('aria-expanded') })`)
  expect(up2.t.length === 3 && up2.t[2] === 'QA Plan futuro C' && up2.exp === 'true', '«Ver 1 más» expands the upcoming group', JSON.stringify(up2))
  await page.shot('journal-planned-upcoming')

  // Shared editor opens a planned block that was never loaded by the calendar.
  await page.click({ within: 'document', sel: '.journal-upcoming .journal-upcoming-row', nth: 2 })
  const ed = await page.waitFor(`(() => { const d = document.querySelector('dialog[open]'); return d && d.querySelector('form.editor') && d.querySelector('.state-pill')?.textContent.includes('Planificado') && d.querySelector('input[placeholder="¿En qué trabajaste?"]')?.value })()`, 4000).catch(() => null)
  expect(ed === 'QA Plan futuro C', 'opening a planned journal entry uses the shared editor', String(ed))
  await closeTopDialog()

  // Search and task filter work across both kinds.
  await page.setValue({ within: 'document', sel: '.journal-search input' }, 'futuro B')
  await sleep(200)
  let t = await page.texts({ within: 'document', sel: '.journal-entry-title' })
  expect(t.join('|') === 'QA Plan futuro B', 'search finds a planned block', t.join(' | '))
  await page.setValue({ within: 'document', sel: '.journal-search input' }, '')
  await sleep(200)

  // «Filtros» switch: hide planned, remembered across reload, Limpiar restores.
  await page.click({ within: 'document', sel: '.journal-filters-btn' })
  await page.waitFor(`!!document.querySelector('dialog[open] .form-stack')`, 3000, 'filters sheet')
  const sw = await page.eval(`(() => { const l = __qa.all({sel:'dialog[open] label.journal-switch', text:'Mostrar bloques planificados'})[0]; const i = l?.querySelector('input'); return i && { checked: i.checked, role: i.getAttribute('role') } })()`)
  expect(sw?.checked === true && sw?.role === 'switch', '«Mostrar bloques planificados» switch is on by default', JSON.stringify(sw))
  await page.click({ sel: 'dialog[open] label.journal-switch', text: 'Mostrar bloques planificados' })
  await page.click({ sel: '.sheet-foot button', text: 'Ver' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  const hidden = async () => page.eval(`({ t: [...document.querySelectorAll('.journal-entry-title')].map(e => e.textContent), up: !!document.querySelector('.journal-upcoming'), planned: document.querySelectorAll('.journal-entry[data-kind="planned"]').length, badge: document.querySelector('.journal-filters-btn .count-badge')?.textContent, pref: JSON.parse(localStorage.getItem('cw.ui.v1') || '{}')['journal.planned'] })`)
  let h = await hidden()
  expect(h.planned === 0 && !h.up && h.t.includes(S.loggedEdited) && h.badge === '1' && h.pref === false, 'switch off hides every planned block and counts as an active filter', JSON.stringify(h))
  await page.reload()
  await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry-title', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 8000, 'journal after reload')
  h = await hidden()
  expect(h.planned === 0 && !h.up && h.pref === false, 'hidden-planned choice is remembered after reload', JSON.stringify(h))
  await page.click({ within: 'document', sel: '.journal-filters-btn' })
  await page.waitFor(`!!document.querySelector('dialog[open] .form-stack')`, 3000, 'filters sheet')
  await page.click({ sel: '.sheet-foot button', text: 'Limpiar' })
  await page.click({ sel: '.sheet-foot button', text: 'Ver' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  await page.waitFor(`!!document.querySelector('.journal-upcoming')`, 3000).catch(() => false)
  h = await hidden()
  // Timeline (past plan) and the collapsed «Próximamente» group are separate lists.
  expect(h.planned >= 1 && h.up && ['QA Plan futuro A', 'QA Plan futuro B'].every((x) => h.t.includes(x)) && h.pref === true, 'Limpiar shows planned blocks again', JSON.stringify(h))

  // Task filter keeps the planned block of that task (checked again with the main filter test below).
  S.futurePlanTask = 'QA Plan futuro A'
  S.futurePlans = fut.filter(Boolean)
}

async function flowJournal() {
  await go('#/bitacora')
  await page.waitFor(`!!document.querySelector('.journal')`, 5000)
  // Default "Todo" view (client-side, last 30 days)
  const scope = await page.eval(`document.querySelector('.journal-project-name')?.textContent`)
  expect(scope === 'Todo', 'Bitácora opens on the "Todo" scope', scope)
  const todo = await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 5000).catch(() => false)
  expect(todo, 'Bitácora "Todo" view lists the edited entry')
  const todoInfo = await page.eval(`(() => { const li = __qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}})[0]; return li && { strong: li.querySelector('.markdown strong')?.textContent, att: [...li.querySelectorAll('.att-name')].map(e => e.textContent) } })()`)
  expect(todoInfo?.strong === 'negrita' && todoInfo?.att?.includes('qa-attachment.png'), '"Todo" view renders notes Markdown + attachment', JSON.stringify(todoInfo))

  let w = page.waitResponse('GET', /\/projects\/[^/]+\/journal(\?|$)/)
  await journalScope(S.project)
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'project scope → GET /projects/:id/journal 200', `status=${r?.status}`)
  const tabs = await page.eval(`[...document.querySelectorAll('.journal-tabs [role="tab"]')].map(t => t.id + ':' + t.getAttribute('aria-selected'))`)
  expect(tabs.join(',') === 'journal-tab-entries:true,journal-tab-files:false', 'project scope shows Entradas/Archivos tabs, Entradas selected', tabs.join(','))
  const shown = await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry-title', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 3000).catch(() => false)
  if (!shown) {
    const j = parseJson(r?.text) ?? {}
    const shape = `top-level keys {${Object.keys(j).join(',')}}; days=${j.days?.length}`
    const empty = await page.eval(`document.querySelector('.journal .empty-state')?.innerText`)
    expect(false, 'project Bitácora lists the project entries', `server ProjectJournal ${shape} → UI shows "${(empty ?? '').replace(/\n/g, ' ')}"`)
    throw new Error('project journal empty; remaining journal checks skipped')
  }
  expect(true, 'project Bitácora lists the project entries')
  const info = await page.eval(`(() => {
    const li = __qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}})[0]
    return li && { strong: li.querySelector('.markdown strong')?.textContent, link: li.querySelector('.markdown a')?.href, att: [...li.querySelectorAll('.att-name')].map(e => e.textContent), tags: [...li.querySelectorAll('.chip-row .tag-pill')].map(e => e.textContent).join(' '), project: li.querySelector('.project-label')?.textContent, quitar: !!li.querySelector('.att-meta .text-btn') }
  })()`)
  expect(info?.strong === 'negrita', 'journal renders Markdown notes', JSON.stringify(info))
  expect(info?.att?.includes('qa-attachment.png'), 'journal shows the uploaded attachment')
  expect(!info?.quitar, 'journal attachments are read-only (no Quitar)')
  soft(info?.tags?.includes(S.tag), 'journal shows entry tag pill', info?.tags)
  const others = await page.texts({ within: 'document', sel: '.journal-entry-title' })
  rec('INFO', 'journal entries listed for project', others.join(' | '))
  await journalPlanned(r, others)

  // Task filter (Filtros sheet)
  await page.click({ within: 'document', sel: '.journal-filters-btn' })
  await page.waitFor(`!!document.querySelector('dialog[open] .form-stack select')`, 3000, 'filters sheet')
  const taskSel = await page.eval(`(() => { const s = [...document.querySelectorAll('dialog[open] select')].find(s => [...s.options].some(o => o.textContent === ${JSON.stringify(S.task)})); if (!s) return null; s.dataset.qa = 'task-filter'; return 'task-filter' })()`)
  expect(!!taskSel, 'Filtros sheet offers the project task', taskSel)
  if (taskSel) {
    await page.eval(`(() => { const s = document.querySelector('[data-qa="task-filter"]'); __qa.setValue(s, [...s.options].find(o => o.textContent === ${JSON.stringify(S.task)}).value) })()`)
    await page.click({ sel: '.sheet-foot button', text: 'Ver' })
    await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
    const t = await page.texts({ within: 'document', sel: '.journal-entry-title' })
    expect(t.includes(S.loggedEdited) && t.includes(S.quickDesc) && !t.includes(S.timer1), 'task filter keeps only entries of that task (logged block + quick-activity timer), drops project-only timer', t.join(' | '))
    expect(t.includes(S.futurePlanTask) && !t.includes(S.plan) && !t.includes('QA Plan futuro B'), 'task filter keeps the planned block of that task and drops project-only plans', t.join(' | '))
    const badge = await page.eval(`document.querySelector('.journal-filters-btn .count-badge')?.textContent`)
    soft(badge === '1', 'Filtros button shows 1 active filter', badge)
    await page.click({ within: 'document', sel: '.journal-filters-btn' })
    await page.click({ sel: '.sheet-foot button', text: 'Limpiar' })
    await page.click({ sel: '.sheet-foot button', text: 'Ver' })
    await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
    const t2 = await page.texts({ within: 'document', sel: '.journal-entry-title' })
    expect(t2.includes(S.timer1), 'Limpiar removes the task filter', t2.join(' | '))
  }

  // Files tab + viewer
  await page.click({ within: 'document', sel: '#journal-tab-files' })
  await page.waitFor(`document.querySelectorAll('.file-rows .file-row').length > 0`, 5000, 'files list')
  const sel = await page.eval(`document.querySelector('#journal-tab-files').getAttribute('aria-selected')`)
  expect(sel === 'true', 'Archivos tab selected', sel)
  const badge = await page.eval(`document.querySelector('#journal-tab-files .count-badge')?.textContent`)
  expect(badge === '1', 'Archivos tab badge counts 1 file', badge)
  const card = await page.eval(`document.querySelector('.file-rows .file-row')?.innerText`)
  soft(card?.includes(S.loggedEdited), 'file row links back to its entry description', card?.replace(/\n/g, ' '))
  const dl = page.waitResponse('GET', /\/attachments\/[^/]+\/content$/, 3000)
  await page.click({ within: 'document', sel: '.file-rows .file-row' })
  await dl
  const img = await page.waitFor(`(() => { const i = document.querySelector('dialog[open].viewer img'); return i && i.complete && i.naturalWidth })()`, 5000).catch(() => 0)
  expect(img === 24, 'attachment preview viewer opens and shows the PNG', `naturalWidth=${img}`)
  const dis = await page.eval(`__qa.all({sel:'.sheet-foot button', text:'Descargar'})[0]?.disabled`)
  expect(dis === false, 'viewer Descargar button enabled')
  const t0 = Date.now()
  await page.click({ sel: '.sheet-foot button', text: 'Descargar' })
  const d = await waitDownload(t0, (x) => x.name === 'qa-attachment.png', 5000)
  soft(d?.state === 'completed', 'viewer Descargar downloads qa-attachment.png', JSON.stringify(d && { name: d.name, state: d.state }))
  await page.click({ sel: '.sheet-head button[aria-label="Cerrar"]' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  // keyboard between tabs
  await page.eval(`document.querySelector('#journal-tab-files').focus()`)
  await page.key('ArrowLeft')
  const back = await page.eval(`document.querySelector('#journal-tab-entries').getAttribute('aria-selected') === 'true' && document.activeElement?.id`)
  soft(back === 'journal-tab-entries', 'ArrowLeft moves to Entradas tab', String(back))
  await journalScope('Todo')
  // "Todo" scope: same rules (past plan in its day, future ones in Próximamente).
  await page.waitFor(`!!document.querySelector('.journal-upcoming')`, 5000).catch(() => false)
  const todoPlan = await page.eval(`({ past: __qa.all({within:'document', sel:'.journal-days .journal-entry[data-kind="planned"]', text:${JSON.stringify(S.plan)}}).length, up: [...document.querySelectorAll('.journal-upcoming .journal-entry-title')].map(e => e.textContent) })`)
  expect(todoPlan.past === 1 && todoPlan.up[0] === 'QA Plan futuro A', '"Todo" scope shows planned blocks the same way', JSON.stringify(todoPlan))
  for (const id of S.futurePlans ?? []) await api('DELETE', `/entries/${id}`)
}

async function flowGoals() {
  await go('#/objetivos')
  await page.waitFor(`!!document.querySelector('.goals')`, 5000)
  await page.click({ within: 'document', sel: '.page-head button', text: 'Nuevo objetivo' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input[placeholder="Ej.: Escritura profunda"]' }, 'Meta semanal QA')
  const weekly = await page.eval(`__qa.all({sel:'.cw-segments button', text:'Semanal'})[0]?.getAttribute('aria-pressed')`)
  expect(weekly === 'true', 'Semanal is the default period', weekly)
  await page.click({ sel: '[aria-label="Presentación de la meta"] button', text: 'Manual' })
  await page.waitFor(`document.querySelectorAll('dialog[open] .cw-dial-manual input[type="number"]').length === 2`, 3000, 'goal manual fields')
  await page.setValue({ sel: '.cw-dial-manual input[type="number"]', nth: 0 }, '3')
  await page.setValue({ sel: '.cw-dial-manual input[type="number"]', nth: 1 }, '0')
  await page.setValue({ sel: 'select', nth: 0 }, 'project')
  await page.selectByText({ sel: 'select', nth: 1 }, S.project)
  let w = page.waitResponse('POST', /\/api\/v1\/goals$/)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status < 300, 'POST /goals creates weekly project goal', `status=${r?.status} ${r?.status >= 300 ? r?.text : ''}`)
  await page.waitFor(`!!document.querySelector('.goal-hero .ring-pct')`, 6000, 'goal hero with ring')
  await sleep(500)
  const prog = list((await api('GET', `/goals/progress?tz=${encodeURIComponent(S.tz)}`)).body, 'progress', 'goals')[0]
  rec('INFO', 'GET /goals/progress', JSON.stringify(prog && { actual: prog.actual_seconds, target: prog.target_seconds, ratio: prog.progress_ratio, pacing: prog.pacing_status, expected: prog.expected_seconds, streak: [prog.current_streak, prog.best_streak], period: [prog.period_start, prog.period_end] }))
  // Expected actual = logged project entries this week (all created today)
  const from = new Date(Date.now() - 2 * 86400_000).toISOString()
  const to = new Date(Date.now() + 86400_000).toISOString()
  const entries = list((await api('GET', `/entries?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).body, 'entries')
  const mine = entries.filter((e) => e.project_id === S.projectId && e.kind === 'logged' && !e.deleted_at)
  const expectSecs = mine.reduce((a, e) => a + entrySecs(e), 0)
  expect(prog && Math.abs(prog.actual_seconds - expectSecs) <= 5, 'goal actual_seconds matches sum of logged project time', `api=${prog?.actual_seconds}s expected≈${expectSecs.toFixed(0)}s over ${mine.length} entries`)
  expect(prog?.target_seconds === 3 * 3600, 'goal target 3 h persisted', `${prog?.target_seconds}`)
  const ui = await page.eval(`(() => {
    const h = document.querySelector('.goal-hero')
    const fill = h.querySelector('.ring-fill'); const r = Number(fill.getAttribute('r'))
    const dash = Number(fill.getAttribute('stroke-dasharray').split(' ')[0])
    return { pct: h.querySelector('.ring-pct')?.textContent, actual: h.querySelector('.goal-actual')?.textContent, numbers: h.querySelector('.goal-numbers')?.innerText, pacing: h.querySelector('.pacing-pill')?.innerText, tone: h.querySelector('.pacing-pill')?.dataset.tone, streaks: [...h.querySelectorAll('.streaks strong')].map(s => s.textContent), ringRatio: dash / (2 * Math.PI * r), scope: h.querySelector('.goal-hero-scope')?.textContent }
  })()`)
  rec('INFO', 'goal hero UI', JSON.stringify(ui))
  const pct = Math.round(Math.min(1, prog?.progress_ratio ?? 0) * 100)
  expect(ui.pct === `${pct}%`, 'ring % label matches API progress_ratio', `${ui.pct} vs ${pct}%`)
  expect(Math.abs(ui.ringRatio - Math.min(1, prog?.progress_ratio ?? 0)) < 0.01, 'ring arc length matches progress ratio', ui.ringRatio.toFixed(3))
  const PACE = { met: 'Cumplido', ahead: 'Adelantado', on_track: 'En ritmo', behind: 'Atrasado' }
  expect(ui.pacing?.includes(PACE[prog?.pacing_status]), 'pacing pill matches API pacing_status', `${ui.pacing} vs ${prog?.pacing_status}`)
  expect(ui.streaks[0] === String(prog?.current_streak) && ui.streaks[1] === String(prog?.best_streak), 'streak numbers match API', ui.streaks.join('/'))
  expect(ui.scope?.includes(S.project), 'goal scope label names the project', ui.scope)
  soft(prog && prog.expected_seconds >= 0 && prog.expected_seconds <= prog.target_seconds, 'expected_seconds within [0, target]', `${prog?.expected_seconds}`)

  // Second goal set entirely through the circular dial (pointer drag + keyboard).
  await page.click({ within: 'document', sel: '.page-head button', text: 'Nuevo objetivo' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input[placeholder="Ej.: Escritura profunda"]' }, S.dialGoal)
  await page.click({ sel: '[aria-label="Presentación de la meta"] button', text: 'Dial visual' })
  const handle = 'dialog[open] .cw-dial__handle[aria-label="Meta"]'
  await page.waitFor(`!!document.querySelector('${handle}')`, 3000, 'goal dial handle')
  const gv = () => page.eval(`Number(document.querySelector('${handle}').getAttribute('aria-valuenow'))`)
  await page.eval(`document.querySelector('${handle}').focus()`)
  await page.key('Home')
  const v0 = await gv()
  expect(v0 === 0, 'goal dial: Home sets 0', `${v0}`)
  const zeroErr = await page.eval(`!!document.querySelector('dialog[open] .cw-dial-issue[data-level="error"]')`)
  soft(zeroErr, 'goal dial flags a zero target as an error')
  const g = await dialHandleGeom(handle)
  await arcDrag(g.cx, g.cy, g.radius, g.deg, g.deg + 90, 16)
  const v1 = await gv()
  const g1 = await dialHandleGeom(handle, false)
  expect(v1 === 9000, 'goal dial: quarter-turn drag = 2 h 30 min (10 h per lap)', `${v1}s from ${g.deg.toFixed(1)}° → handle now at ${g1?.deg.toFixed(1)}°; stage moved ${((g1?.svgTop ?? 0) - g.svgTop).toFixed(1)}px during the drag`)
  await page.eval(`document.querySelector('${handle}').focus()`)
  await page.key('PageUp')
  await page.key('ArrowUp', { shift: true })
  const v2 = await gv()
  expect(v2 === v1 + 3600 + 300, 'goal dial: PageUp +1 h and Shift+↑ +5 min', `${v1} → ${v2}`)
  const centre = await page.eval(`document.querySelector('dialog[open] .cw-dial__duration')?.textContent?.replace(/\\s+/g, ' ')`)
  const hh = Math.floor(v2 / 3600)
  const mm = Math.round((v2 % 3600) / 60)
  soft(new RegExp(`^${hh}\\s*h\\s*${String(mm).padStart(2, '0')}\\s*min$`).test(centre ?? ''), 'goal dial centre shows the value', `${centre} vs ${hh}h${mm}`)
  w = page.waitResponse('POST', /\/api\/v1\/goals$/)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  r = await w
  if (r) r.text = await page.body(r.requestId)
  const sent = parseJson(r?.postData)
  expect(r?.status < 300 && sent?.target_seconds === v2, 'dial goal POST /goals sends the dial value', `status=${r?.status} target_seconds=${sent?.target_seconds} dial=${v2}`)
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  const goals = list((await api('GET', '/goals')).body, 'goals')
  const dg = goals.find((x) => x.name === S.dialGoal)
  S.dialGoalId = dg?.id
  expect(dg?.target_seconds === v2 && dg?.period === 'weekly' && dg?.scope?.type === 'all', 'dial goal persisted with the dial target', JSON.stringify(dg && { t: dg.target_seconds, period: dg.period, scope: dg.scope }))
  const cardShown = await page.waitFor(`__qa.all({within:'document', sel:'.goal-card', text:${JSON.stringify(S.dialGoal)}}).length === 1`, 4000).catch(() => false)
  expect(cardShown, 'dial goal appears as a goal card next to the hero')
  // Re-open: the dial shows the stored value.
  await page.click({ within: 'document', sel: `.goal-card button[aria-label="Editar ${S.dialGoal}"]` })
  await page.waitFor(`!!document.querySelector('${handle}')`, 3000)
  const reopened = await gv()
  expect(reopened === v2, 'editing the goal shows the stored value on the dial', `${reopened}`)
  await page.click({ sel: '.sheet-head button[aria-label="Cerrar"]' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
}

/** Desktop report filters live in an inline drawer: open, pick, Aplicar. */
async function reportFilters(pick) {
  if (!(await page.eval(`!!document.querySelector('#report-filter-drawer')`))) await page.click({ within: 'document', sel: '.report-bar-actions button', text: 'Filtros' })
  await page.waitFor(`!!document.querySelector('#report-filter-drawer')`, 3000, 'filter drawer')
  for (const p of pick) await page.click({ within: '#report-filter-drawer', sel: '.report-filter-panel button', text: p })
  await page.click({ within: '#report-filter-drawer', sel: '.report-drawer-foot button', text: 'Aplicar' })
  await page.waitFor(`!document.querySelector('#report-filter-drawer')`, 3000, 'drawer closes on Aplicar')
  await sleep(200)
}

async function flowReports() {
  await go('#/reportes')
  await page.waitFor(`!!document.querySelector('.reports .kpis')`, 5000)
  await page.click({ within: 'document', sel: '.report-bar-actions button', text: 'Filtros' })
  await page.click({ within: '#report-filter-drawer', sel: '.report-filter-panel button', text: 'Últimos 7 días' })
  const p7 = await page.eval(`__qa.all({within:'#report-filter-drawer', sel:'.report-filter-panel button', text:'Últimos 7 días'})[0].getAttribute('aria-pressed')`)
  expect(p7 === 'true', 'range preset "Últimos 7 días" selectable', p7)
  const notYet = await page.eval(`document.querySelector('.report-summary strong')?.textContent`)
  soft(notYet === 'Esta semana', 'filter draft is not applied before Aplicar', notYet)
  await reportFilters(['Esta semana', '60m'])
  const summary = await page.eval(`document.querySelector('.report-summary')?.innerText.replace(/\\s+/g, ' ')`)
  expect(/Esta semana/.test(summary ?? '') && /Enfoque ≥ 60 min/.test(summary ?? ''), 'applied filters show in the summary bar', summary)
  const kpis = await page.eval(`[...document.querySelectorAll('.kpi')].map(k => ({ label: k.querySelector('.kpi-label')?.innerText.trim(), value: k.querySelector('.kpi-value')?.innerText.trim(), sub: k.querySelector('.kpi-sub')?.innerText.trim() }))`)
  rec('INFO', 'KPI cards @60min', JSON.stringify(kpis))
  expect(kpis.length === 5, '5 KPI cards render', `${kpis.length}`)
  const focus = kpis.find((k) => /Enfoque profundo/.test(k.label ?? ''))
  expect(/1 sesión de 60 min/.test(focus?.sub ?? ''), 'deep-focus @60 min counts the 2h block as 1 session', focus?.sub)
  const plan = kpis.find((k) => /Plan vs real/.test(k.label ?? ''))
  soft(plan && plan.value !== 'Sin plan', 'Plan vs real KPI computes adherence', plan?.value)
  await reportFilters(['25m'])
  const focus25 = await page.eval(`[...document.querySelectorAll('.kpi')].find(k => /Enfoque profundo/.test(k.innerText))?.querySelector('.kpi-sub')?.innerText`)
  rec('INFO', 'deep-focus @25 min', focus25)
  expect(/de 25 min/.test(focus25 ?? ''), 'focus threshold 25 min applied', focus25)

  // server analytics vs client KPI
  const tz = S.tz
  const wk = await page.eval(`document.querySelector('.report-summary-dates')?.textContent`)
  const totalTxt = kpis.find((k) => /Total registrado/.test(k.label ?? ''))?.value
  const [wkFrom, wkTo] = (wk ?? '').match(/\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4}/g) ?? []
  const iso = (d) => (d && d.includes('/') ? d.split('/').reverse().join('-') : d)
  const saBad = await api('GET', `/reports/analytics?from=${encodeURIComponent(new Date(Date.now() - 86400_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}&tz=${encodeURIComponent(tz)}&focus_threshold_mins=60`)
  rec('INFO', "server /reports/analytics with ISO-datetime params", `status=${saBad.status} ${JSON.stringify(saBad.body)}`)
  const sa = await api('GET', `/reports/analytics?from=${iso(wkFrom)}&to=${iso(wkTo)}&deep_work_threshold_seconds=3600`)
  rec('INFO', 'server /reports/analytics (YYYY-MM-DD week)', `status=${sa.status} total_logged=${sa.body?.total_logged_seconds}s planned=${sa.body?.total_planned_seconds}s adherence=${sa.body?.planned_adherence_ratio} entries=${sa.body?.entry_count} focus=${JSON.stringify(sa.body?.focus)}; UI total=${totalTxt} (${wk})`)
  expect(sa.status === 200, 'GET /reports/analytics?from=YYYY-MM-DD 200', `${sa.status} (${wk})`)
  const uiTotalH = Number((totalTxt ?? '').match(/(\d+) h/)?.[1] ?? 0) + Number((totalTxt ?? '').match(/(\d+) min/)?.[1] ?? 0) / 60
  soft(sa.status === 200 && Math.abs(sa.body.total_logged_seconds / 3600 - uiTotalH) < 0.05, 'client-computed "Total registrado" agrees with server analytics', `server=${(sa.body?.total_logged_seconds / 3600).toFixed(3)} h UI=${totalTxt}`)
  const csvOk = await api('GET', `/reports/export.csv?from=${iso(wkFrom)}&to=${iso(wkTo)}`)
  rec('INFO', 'server CSV with YYYY-MM-DD params', `status=${csvOk.status}`)

  const cols = await page.count({ within: 'document', sel: '.chart svg .chart-col' })
  expect(cols === 7, 'daily stacked bars: 7 day columns', `${cols}`)
  const rects = await page.eval(`document.querySelectorAll('.chart svg rect').length`)
  soft(rects > 7, 'stacked bars draw project segments', `${rects} rects`)
  const cells = await page.count({ within: 'document', sel: '.heatmap .heat-cell', visible: false })
  expect(cells === 168, '7×24 heatmap has 168 cells', `${cells}`)
  const lit = await page.eval(`[...document.querySelectorAll('.heatmap .heat-cell')].filter(c => c.dataset.level !== '0').length`)
  expect(lit > 0, 'heatmap has non-empty cells for logged hours', `${lit}`)
  await page.click({ within: 'document', sel: 'button.cw-chip', text: 'Ver como tabla' })
  const table = await page.eval(`(() => { const t = document.querySelector('.heatmap-wrap table'); return t && { rows: t.querySelectorAll('tbody tr').length, cols: t.querySelectorAll('thead th').length } })()`)
  expect(table?.rows === 7 && table?.cols === 25, 'accessible heatmap table toggle: 7 rows × 24 h', JSON.stringify(table))
  await page.click({ within: 'document', sel: 'button.cw-chip', text: 'Ver como tabla' })

  await page.click({ within: 'document', sel: 'button.breakdown-row', text: S.project })
  const kids = await page.texts({ within: 'document', sel: '.breakdown-children li' })
  expect(kids.some((k) => k.includes(S.task)), 'project → task drill-down lists the task', kids.join(' | '))
  const exp = await page.eval(`__qa.all({within:'document', sel:'button.breakdown-row', text:${JSON.stringify(S.project)}})[0].getAttribute('aria-expanded')`)
  expect(exp === 'true', 'drill-down row aria-expanded=true', exp)

  // Project filter chip narrows the report
  await page.click({ within: 'document', sel: '.report-bar-actions button', text: 'Filtros' })
  await page.click({ within: '#report-filter-drawer', sel: 'button.cw-chip', text: S.project })
  await page.click({ within: '#report-filter-drawer', sel: '.report-drawer-foot button', text: 'Aplicar' })
  await sleep(250)
  const filtered = await page.eval(`({ badge: document.querySelector('.report-bar-actions .count-badge')?.textContent, rows: [...document.querySelectorAll('.breakdown button.breakdown-row .breakdown-name')].map(e => e.textContent) })`)
  expect(filtered.badge === '1' && filtered.rows.length === 1 && filtered.rows[0] === S.project, 'project filter leaves only that project in the breakdown', JSON.stringify(filtered))
  await page.click({ within: 'document', sel: '.report-bar-actions button', text: 'Filtros' })
  await page.click({ within: '#report-filter-drawer', sel: 'button.cw-chip', text: S.project })
  await page.click({ within: '#report-filter-drawer', sel: '.report-drawer-foot button', text: 'Aplicar' })
  await sleep(250)

  const exportPick = async (label) => {
    await page.click({ within: 'document', sel: '.report-export-btn' })
    await page.waitFor(`!!document.querySelector('.report-export-menu')`, 3000, 'export menu')
    await page.click({ within: '.report-export-menu', sel: 'button[role="menuitem"]', text: label })
  }
  const t0 = Date.now()
  const w = page.waitResponse('GET', /\/reports\/export\.csv/)
  await exportPick('CSV')
  const r = await w
  expect(r?.status === 200, 'CSV export GET /api/v1/reports/export.csv → 200', `status=${r?.status} ${r?.url.replace(BASE, '').slice(0, 160)}`)
  const d = await waitDownload(t0, (x) => /\.csv$/.test(x.name ?? ''), 8000)
  if (d?.state === 'completed' && existsSync(d.path)) {
    const csv = readFileSync(d.path, 'utf8')
    const lines = csv.trim().split(/\r?\n/)
    rec('INFO', 'CSV header', lines[0])
    expect(lines.length >= 3 && csv.includes(S.loggedEdited), 'CSV download contains the logged entry', `${d.name}, ${lines.length} lines${r?.status !== 200 ? ' — produced by the silent client-side fallback, not the server export' : ''}`)
  } else expect(false, 'CSV file download completes', JSON.stringify(d))
  const t1 = Date.now()
  await exportPick('JSON')
  const dj = await waitDownload(t1, (x) => /\.json$/.test(x.name ?? ''), 5000)
  soft(dj?.state === 'completed', 'JSON report download completes', JSON.stringify(dj && { name: dj.name, state: dj.state }))
}

async function flowWear() {
  const open = async () => {
    const w = page.waitResponse('POST', /\/auth\/wear-pair\/create$/)
    await page.click({ within: 'document', sel: '.topbar button[aria-label="Vincular reloj Wear OS"]' })
    const r = await w
    if (r) r.text = await page.body(r.requestId)
    return r
  }
  const r = await open()
  expect(r?.status === 200 || r?.status === 201, 'POST /auth/wear-pair/create succeeds', `status=${r?.status}`)
  const code = await page.waitFor(`(() => { const o = document.querySelector('dialog[open] .pair-code'); return o && /^\\d{3} \\d{3}$/.test(o.textContent) && o.textContent })()`, 5000).catch(() => null)
  const apiCode = parseJson(r?.text)?.code ?? null
  expect(!!code && code.replace(' ', '') === apiCode, 'dialog shows the real 6-digit code (grouped 3+3)', `${code} vs api ${apiCode ? apiCode.replace(/\d/g, '•') : null}`)
  const t1 = await page.eval(`document.querySelector('dialog[open] .pair-expiry .cw-timer')?.textContent`)
  await sleep(2200)
  const t2 = await page.eval(`document.querySelector('dialog[open] .pair-expiry .cw-timer')?.textContent`)
  expect(!!t1 && !!t2 && t1 !== t2, 'expiry countdown ticks', `${t1} → ${t2}`)
  const aria = await page.eval(`document.querySelector('dialog[open] .pair-code')?.getAttribute('aria-label')`)
  soft(/^Código \d( \d){5}$/.test(aria ?? ''), 'code has spelled-out aria-label for screen readers')
  const regen = await page.eval(`__qa.all({sel:'.sheet-foot button', text:'Regenerar'}).length`)
  rec('INFO', '"Regenerar" only offered once the code expired or failed (by design)', `visible now=${regen}`)
  // A fresh code: close and reopen the dialog (each open requests a new code).
  await page.click({ sel: '.sheet-foot button', text: 'Cancelar' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  const r2 = await open()
  const code2 = parseJson(r2?.text)?.code ?? null
  expect(r2?.status < 300 && !!code2 && code2 !== apiCode, 'reopening the dialog fetches a fresh code', `status=${r2?.status}`)
  const shown2 = await page.waitFor(`(() => { const o = document.querySelector('dialog[open] .pair-code'); return o && /^\\d{3} \\d{3}$/.test(o.textContent) && o.textContent })()`, 5000).catch(() => null)
  expect(shown2?.replace(' ', '') === code2, 'dialog shows the fresh code')
  // Exchange the fresh code like the watch would (validates it is real)
  const ex = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2, device_name: 'QA Watch' }) })
  const exb = await ex.json().catch(() => null)
  expect(ex.status === 200 && !!exb?.access_token, 'displayed code exchanges for watch tokens (POST /auth/wear-pair/exchange)', `status=${ex.status}`)
  const reuse = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2 }) })
  expect(reuse.status === 401, 'pairing code is single-use (reuse → 401)', `status=${reuse.status}`)
  const stale = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: apiCode }) })
  soft(stale.status === 401, 'previous code invalidated after a new one is issued (or still valid until expiry)', `status=${stale.status}`)
  await page.click({ sel: '.sheet-foot button', text: 'Cancelar' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
}

/** Point inside the viewport but outside the open sheet's panel: a backdrop press. */
async function backdropPoint() {
  return page.eval(`(() => {
    const d = [...document.querySelectorAll('dialog[open]')].pop()
    const r = d.querySelector('.sheet-inner').getBoundingClientRect()
    const cands = [[8, 8], [innerWidth - 8, 8], [8, innerHeight - 8], [innerWidth / 2, 8], [8, innerHeight / 2]]
    for (const [x, y] of cands) if (!(x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) && document.elementFromPoint(x, y) === d) return { x, y }
    return null
  })()`)
}
async function pressAt(p) {
  await page.mouse('mouseMoved', p.x, p.y)
  await page.mouse('mousePressed', p.x, p.y, 1)
  await page.mouse('mouseReleased', p.x, p.y)
  await sleep(300)
}

/** Implicit dismissals (Escape, backdrop) never discard a draft; a clean sheet closes. */
async function flowSheetGuard() {
  await go('#/objetivos')
  const openGoal = async () => {
    await page.click({ within: 'document', sel: '.page-head button', text: 'Nuevo objetivo' })
    await page.waitFor(`!!document.querySelector('dialog[open] input[placeholder="Ej.: Escritura profunda"]')`, 3000, 'goal sheet')
    await sleep(150)
  }
  const state = () => page.eval(`({ open: document.querySelectorAll('dialog[open]').length, guard: !!document.querySelector('dialog[open] .sheet-guard'), name: document.querySelector('dialog[open] input[placeholder="Ej.: Escritura profunda"]')?.value ?? null })`)

  // Clean: Escape closes
  await openGoal()
  await page.eval(`document.querySelector('dialog[open] input[placeholder="Ej.: Escritura profunda"]').focus()`)
  await page.key('Escape')
  await sleep(300)
  let s = await state()
  expect(s.open === 0, 'clean sheet: Escape closes it', JSON.stringify(s))
  if (s.open) await closeTopDialog()
  // Clean: backdrop closes
  await openGoal()
  let bp = await backdropPoint()
  expect(!!bp, 'backdrop area reachable outside the sheet', JSON.stringify(bp))
  if (bp) await pressAt(bp)
  s = await state()
  expect(s.open === 0, 'clean sheet: backdrop press closes it', JSON.stringify(s))
  if (s.open) await closeTopDialog()

  // Dirty: Escape shows the guard and keeps the draft
  const posts0 = apiLog.filter((x) => x.method === 'POST' && /\/goals$/.test(x.path)).length
  await openGoal()
  await page.type({ sel: 'input[placeholder="Ej.: Escritura profunda"]' }, S.guardGoal)
  const dirty = await page.eval(`document.querySelector('dialog[open] form[data-dirty]')?.dataset.dirty`)
  expect(dirty === 'true', 'goal form declares data-dirty="true" after typing', dirty)
  await page.key('Escape')
  await sleep(300)
  s = await state()
  expect(s.open === 1 && s.guard && s.name === S.guardGoal, 'dirty sheet: Escape keeps it open, shows the guard and the draft', JSON.stringify(s))
  const guardText = await page.eval(`document.querySelector('dialog[open] .sheet-guard')?.innerText.replace(/\\s+/g, ' ')`)
  soft(/cambios sin guardar/.test(guardText ?? '') && /Seguir editando/.test(guardText ?? '') && /Descartar/.test(guardText ?? ''), 'guard offers Seguir editando / Descartar cambios', guardText)
  if (s.guard) await page.click({ sel: '.sheet-guard button', text: 'Seguir editando' })
  s = await state()
  expect(s.open === 1 && !s.guard && s.name === S.guardGoal, '"Seguir editando" hides the guard, draft intact', JSON.stringify(s))
  // Dirty: backdrop shows the guard
  bp = await backdropPoint()
  if (bp) await pressAt(bp)
  s = await state()
  expect(s.open === 1 && s.guard && s.name === S.guardGoal, 'dirty sheet: backdrop press keeps it open and shows the guard', JSON.stringify(s))
  // Discard
  if (s.guard) await page.click({ sel: '.sheet-guard button', text: 'Descartar' })
  await sleep(300)
  s = await state()
  const posts1 = apiLog.filter((x) => x.method === 'POST' && /\/goals$/.test(x.path)).length
  expect(s.open === 0 && posts1 === posts0, '"Descartar cambios" closes without saving', JSON.stringify({ ...s, posts: `${posts0}→${posts1}` }))
  await openGoal()
  s = await state()
  expect(s.name === '', 'reopened form starts clean after a discard', JSON.stringify(s))
  await page.click({ sel: '.sheet-head button[aria-label="Cerrar"]' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  const goals = list((await api('GET', '/goals')).body, 'goals')
  expect(!goals.some((g) => g.name === S.guardGoal), 'discarded goal never reached the server')

  // Entry editor: a guarded discard also drops the persisted note draft
  await go('#/calendario')
  await page.click({ within: 'document', sel: '#cal-tab-list' })
  await page.click({ within: 'document', sel: '.agenda .entry-row-main', text: S.loggedEdited })
  await page.waitFor(`!!document.querySelector('dialog[open] form.editor')`, 3000)
  await page.eval(`(() => { const t = document.querySelector('dialog[open] textarea'); t.focus(); t.setSelectionRange(t.value.length, t.value.length) })()`)
  await page.send('Input.insertText', { text: '\n\nBorrador sin guardar' })
  await sleep(200)
  const key = `entry:${S.logId}`
  const draft = await page.eval(`(JSON.parse(localStorage.getItem('cw.drafts.v1') || '{}'))[${JSON.stringify(key)}] || null`)
  expect(!!draft && draft.includes('Borrador sin guardar'), 'editing notes keeps a local draft (cw.drafts.v1)', draft ? 'present' : 'missing')
  await page.key('Escape')
  await sleep(300)
  s = await page.eval(`({ open: document.querySelectorAll('dialog[open]').length, guard: !!document.querySelector('dialog[open] .sheet-guard') })`)
  expect(s.open === 1 && s.guard, 'dirty entry editor: Escape shows the guard', JSON.stringify(s))
  if (s.guard) await page.click({ sel: '.sheet-guard button', text: 'Descartar' })
  await sleep(300)
  const after = await page.eval(`({ open: document.querySelectorAll('dialog[open]').length, draft: (JSON.parse(localStorage.getItem('cw.drafts.v1') || '{}'))[${JSON.stringify(key)}] || null })`)
  const srv = (await api('GET', `/entries/${S.logId}`)).body
  expect(after.open === 0 && !after.draft && srv?.notes === S.notes, 'discard closes the editor, drops the note draft and leaves the server notes untouched', JSON.stringify({ open: after.open, draft: !!after.draft, serverNotesUnchanged: srv?.notes === S.notes }))
  await page.click({ within: 'document', sel: '#cal-tab-week' })
}

async function flowSettings() {
  // Theme cycle via the account menu
  const seen = []
  for (let i = 0; i < 3; i++) {
    const w = page.waitResponse('PUT', /\/api\/v1\/settings$/, 4000)
    await accountMenu('Tema:')
    const r = await w
    await sleep(150)
    const label = await page.eval(`document.querySelector('#account-menu button[aria-label^="Tema:"]')?.getAttribute('aria-label')`)
    const th = await page.eval(`document.documentElement.dataset.theme`)
    const bg = await page.eval(`getComputedStyle(document.body).backgroundColor`)
    seen.push({ now: label, theme: th, bg, put: r?.status ?? 'none' })
  }
  rec('INFO', 'theme toggle cycle', JSON.stringify(seen))
  expect(seen.some((s) => s.theme === 'dark') && seen.some((s) => s.theme === 'light'), 'theme toggle reaches both Dark and Light')
  const bgs = new Set(seen.map((s) => s.bg))
  expect(bgs.size >= 2, 'body background actually changes with theme', [...bgs].join(' / '))
  // Force dark, reload, confirm persisted
  for (let i = 0; i < 3; i++) {
    if (!(await page.eval(`!!document.querySelector('#account-menu')`))) await page.click({ within: 'document', sel: '.topbar button.avatar-btn' })
    const lbl = await page.eval(`document.querySelector('#account-menu button[aria-label^="Tema:"]').getAttribute('aria-label')`)
    if (lbl.startsWith('Tema: Oscuro')) break
    await accountMenu('Tema:')
    await sleep(300)
  }
  await closeAccountMenu()
  await sleep(600)
  const srvTheme = (await api('GET', '/settings')).body
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell')`, 8000)
  const th = await page.eval(`document.documentElement.dataset.theme`)
  expect(th === 'dark', 'dark theme persists after reload', `${th}; server theme_mode=${srvTheme?.theme_mode ?? srvTheme?.settings?.theme_mode}`)

  // Delete planned entry from its editor
  await go('#/calendario')
  await page.click({ within: 'document', sel: '#cal-tab-list' })
  await page.click({ within: 'document', sel: '.agenda .entry-row-main', text: S.plan })
  await page.waitFor(`!!document.querySelector('dialog[open] form.editor')`, 3000)
  const wd = page.waitResponse('DELETE', /\/api\/v1\/entries\/[^/]+$/)
  await page.click({ sel: '.editor-actions button', text: 'Eliminar' })
  const rd = await wd
  expect(rd?.status < 300, 'Eliminar → DELETE /entries/:id', `status=${rd?.status}`)
  await page.waitFor(`!!document.querySelector('.snackbar')`, 3000).catch(() => null)
  const sn = await page.eval(`document.querySelector('.snackbar')?.innerText`)
  soft(/Eliminado/.test(sn ?? '') && /Deshacer/.test(sn ?? ''), 'delete shows "Eliminado … Deshacer" snackbar', sn?.replace(/\n/g, ' '))
  const gone = await page.eval(`__qa.all({within:'document', sel:'.agenda .entry-row', text:${JSON.stringify(S.plan)}}).length`)
  expect(gone === 0, 'deleted entry disappears from the calendar list')
  await page.eval(`document.querySelector('.snackbar-close')?.click()`)

  // Settings → Papelera → Restaurar
  await accountMenu('Ajustes')
  await page.waitFor(`!!document.querySelector('dialog[open] .settings')`, 3000)
  const wt = page.waitResponse('GET', /\/api\/v1\/trash$/)
  await page.click({ sel: 'button', text: 'Ver registros eliminados' })
  const rt = await wt
  expect(rt?.status === 200, 'GET /trash 200', `status=${rt?.status}`)
  await page.waitFor(`__qa.all({sel:'.plain-row', text:${JSON.stringify(S.plan)}}).length > 0`, 3000, 'trash row')
  const row = await page.mark({ sel: '.plain-row', text: S.plan })
  const wr = page.waitResponse('POST', /\/entries\/[^/]+\/restore$/)
  await page.click({ within: page.sel(row), sel: 'button', text: 'Restaurar' })
  const rr = await wr
  expect(rr?.status === 200, 'Restaurar → POST /entries/:id/restore 200', `status=${rr?.status}`)
  await sleep(300)
  const restored = (await api('GET', `/entries/${S.planId}`)).body
  expect(restored && !restored.deleted_at, 'entry restored server-side (deleted_at null)')
  const stillInTrash = await page.eval(`__qa.all({sel:'.plain-row', text:${JSON.stringify(S.plan)}}).length`)
  expect(stillInTrash === 0, 'restored row leaves the trash list')

  // Backup
  const t0 = Date.now()
  const wb = page.waitResponse('GET', /\/api\/v1\/backup$/)
  await page.click({ sel: '#ajustes-copia button', text: 'Exportar' })
  const rb = await wb
  expect(rb?.status === 200, 'Backup → GET /backup 200', `status=${rb?.status}`)
  const d = await waitDownload(t0, (x) => /backup.*\.json$/.test(x.name ?? ''), 6000)
  if (d?.state === 'completed' && existsSync(d.path)) {
    const doc = JSON.parse(readFileSync(d.path, 'utf8'))
    const ents = list(doc.time_entries ?? doc.entries ?? doc.data?.entries, 'entries')
    expect(ents.some((e) => e.description === S.loggedEdited) && JSON.stringify(doc).includes(S.project), 'backup JSON contains entries + catalog', `${d.name}, keys=${Object.keys(doc).join(',')}`)
    soft(!JSON.stringify(doc).includes(S.password) && !/password_hash|refresh_token/.test(JSON.stringify(doc)), 'backup contains no credentials')
  } else expect(false, 'backup download completes', JSON.stringify(d))
  await page.click({ sel: '.sheet-foot button', text: 'Cancelar' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  await page.click({ within: 'document', sel: '#cal-tab-week' })
}

/** A focus block (Bloque de enfoque) is per device and per session: logout must drop it. */
async function flowLogoutFocus() {
  await go('#/temporizadores')
  const qs = '.quickstart--inline'
  await page.type({ within: 'document', sel: `${qs} input.input--lg` }, S.focusDesc)
  await page.click({ within: 'document', sel: `${qs} .focus-strip button`, text: '25m' })
  const w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: `${qs} button.btn-start` })
  const r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status < 300, 'start a timer with a 25 min focus block', `status=${r?.status}`)
  const id = (parseJson(r?.text)?.started ?? parseJson(r?.text))?.id
  S.focusTimerId = id
  const shown = await page.waitFor(`(() => { const c = __qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.focusDesc)}})[0]; return c && c.querySelector('.timer-focus')?.textContent })()`, 4000).catch(() => null)
  expect(/Enfoque 25 min/.test(shown ?? ''), 'timer card shows the focus block', shown)
  const readFocus = `(() => { const ui = JSON.parse(localStorage.getItem('cw.ui.v1') || '{}'); return ui['deck.focus'] || null })()`
  const stored = await page.eval(readFocus)
  expect(!!stored && !!id && !!stored[id] && stored[id].minutes === 25, 'focus intention stored for the started timer', JSON.stringify(stored))

  const lo = page.waitResponse('POST', /\/auth\/logout$/)
  await accountMenu('Salir')
  await lo
  await page.waitFor(`!!document.querySelector('.auth-card')`, 8000, 'auth after logout')
  const atAuth = await page.eval(readFocus)
  expect(!atAuth || Object.keys(atAuth).length === 0, 'logout clears focus intentions from storage (by the time the auth screen shows)', JSON.stringify(atAuth))

  // Immediate re-login: the timer is still running server-side, its focus block must not come back.
  const ok = await loginForm(S.email, S.password)
  expect(ok?.status === 200, 'log back in', `status=${ok?.status}`)
  await page.waitFor(`!!document.querySelector('.shell .topbar')`, 10_000, 'shell after login')
  if (!(await page.eval(`location.hash === '#/temporizadores'`))) await go('#/temporizadores')
  await page.waitFor(`__qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.focusDesc)}}).length === 1`, 6000, 'focus timer card after login')
  await sleep(1500)
  const after = await page.eval(`({ ui: ${readFocus}, card: __qa.all({within:'document', sel:'.timer-card', text:${JSON.stringify(S.focusDesc)}})[0]?.querySelector('.timer-focus')?.textContent || null })`)
  expect(!after.card && (!after.ui || Object.keys(after.ui).length === 0), 'after re-login the running timer has no stale focus block', JSON.stringify(after))

  const card = await timerCard(S.focusDesc)
  const sw = page.waitResponse('POST', /\/timers\/[^/]+\/stop$/)
  await page.click({ within: page.sel(card), sel: 'button', text: 'Detener' })
  const sr = await sw
  expect(sr?.status === 200, 'stop the focus timer', `status=${sr?.status}`)
  await page.eval(`document.querySelector('.snackbar-close')?.click()`)
  // Once no focus block is left, a reload must still boot (the emptied map is persisted).
  await sleep(1500)
  const n0 = consoleErrors.length
  await page.reload()
  const alive = await page.waitFor(`!!document.querySelector('.shell .topbar')`, 8000).catch(() => false)
  expect(alive, 'app still boots after the last focus block ended (reload)', alive ? '' : `white screen; cw.ui.v1=${await page.eval(`localStorage.getItem('cw.ui.v1')`)}; ${consoleErrors.slice(n0).map((c) => c.text.split('\n')[0]).join(' | ')}`)
  if (!alive) {
    await page.eval(`localStorage.removeItem('cw.ui.v1')`)
    await page.reload()
    await page.waitFor(`!!document.querySelector('.shell .topbar')`, 8000)
    rec('INFO', 'WORKAROUND ACTIVE', 'cleared cw.ui.v1 so the remaining flows can run')
  }
}

/** Bottom-bar navigation on phones: direct tab, or through «Más» when the bar overflows. */
async function mobileGo(hash) {
  const inBar = await page.eval(`__qa.all({within:'document', sel:'.shell-bar a[href="${hash}"]'}).length > 0`)
  if (inBar) await page.click({ within: 'document', sel: `.shell-bar a[href="${hash}"]` })
  else {
    await page.click({ within: 'document', sel: '.shell-bar button.nav-more' })
    await page.waitFor(`!!document.querySelector('dialog[open] .nav-more-list')`, 3000, 'Más sheet')
    await page.click({ sel: `.nav-more-list a[href="${hash}"]` })
  }
  await page.waitFor(`location.hash === ${JSON.stringify(hash)}`, 3000)
  return inBar
}

async function flowMobile() {
  // «Más»: at 300 px five destinations cannot fit (64 px minimum each), so the bar overflows.
  await page.viewport({ width: 300, height: 700 })
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell-bar')`, 8000)
  await sleep(500)
  const narrow = await page.eval(`({ items: [...document.querySelectorAll('.shell-bar a.nav-item')].map(a => a.getAttribute('href')), more: (() => { const b = document.querySelector('.shell-bar .nav-more'); return !!b && __qa.visible(b) })() })`)
  expect(narrow.more && narrow.items.length < 5, '300 px: bar overflows into a «Más» button', JSON.stringify(narrow))
  if (narrow.more) {
    await page.click({ within: 'document', sel: '.shell-bar button.nav-more' })
    await page.waitFor(`!!document.querySelector('dialog[open] .nav-more-list')`, 3000, 'Más sheet')
    const listed = await page.eval(`[...document.querySelectorAll('dialog[open] .nav-more-list a')].map(a => a.getAttribute('href'))`)
    const all = ['#/temporizadores', '#/calendario', '#/bitacora', '#/objetivos', '#/reportes']
    expect(JSON.stringify([...narrow.items, ...listed]) === JSON.stringify(all), '«Más» sheet lists exactly the destinations missing from the bar', JSON.stringify({ bar: narrow.items, more: listed }))
    const target = listed[listed.length - 1]
    await page.click({ sel: `.nav-more-list a[href="${target}"]` })
    await page.waitFor(`location.hash === ${JSON.stringify(target)}`, 3000)
    await sleep(300)
    const st = await page.eval(`({ open: document.querySelectorAll('dialog[open]').length, cur: document.querySelector('.shell-bar .nav-more')?.dataset.current || null, expanded: document.querySelector('.shell-bar .nav-more')?.getAttribute('aria-expanded') })`)
    expect(st.open === 0 && st.cur === 'true' && st.expanded === 'false', '«Más» navigation closes the sheet and marks «Más» current', JSON.stringify(st))
    await page.click({ within: 'document', sel: '.shell-bar button.nav-more' })
    await page.waitFor(`!!document.querySelector('dialog[open] .nav-more-list')`, 3000)
    const cur = await page.eval(`document.querySelector('dialog[open] .nav-more-list a[aria-current="page"]')?.getAttribute('href')`)
    expect(cur === target, 'current destination is aria-current inside «Más»', cur)
    await page.key('Escape')
    await sleep(300)
    expect((await openDialogs()) === 0, 'Escape closes the «Más» sheet')
  }

  await page.viewport(MOBILE)
  await page.eval(`location.hash = '#/temporizadores'`)
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell')`, 8000)
  await sleep(400)
  const nav = await page.eval(`({ bar: (() => { const b = document.querySelector('.shell-bar'); return b && __qa.visible(b) })(), rail: (() => { const r = document.querySelector('.shell-rail'); return r && __qa.visible(r) })(), barItems: document.querySelectorAll('.shell-bar a.nav-item').length, more: !!document.querySelector('.shell-bar .nav-more') })`)
  expect(nav.bar && !nav.rail, 'bottom bar visible and rail hidden at 390px', JSON.stringify(nav))
  rec('INFO', 'bottom bar at 390 px', JSON.stringify(nav))
  // start a timer so the live dock exists
  await page.click({ within: 'document', sel: '.deck .cw-fab' })
  await page.waitFor(`!!document.querySelector('dialog[open].deck-composer-sheet input.input--lg')`, 4000, 'composer sheet')
  await page.type({ sel: 'input.input--lg' }, 'Móvil QA')
  const w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ sel: '.sheet-foot button.btn-start' })
  const r = await w
  expect(r?.status < 300, 'mobile: start timer from the composer sheet', `status=${r?.status}`)
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000, 'composer closes')
  const issues = []
  for (const hash of ['#/temporizadores', '#/calendario', '#/bitacora', '#/objetivos', '#/reportes']) {
    const inBar = await mobileGo(hash)
    await sleep(450)
    const m = await page.eval(`(() => {
      const vw = ${MOBILE.width}
      const doc = Math.max(document.documentElement.scrollWidth, innerWidth)
      const scrollerOf = el => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return p } return null }
      const over = []
      for (const el of document.querySelectorAll('.shell-main *, .topbar *, .live-dock *, .shell-bar *')) {
        if (!__qa.visible(el) || el.closest('.nav-probe')) continue
        const r = el.getBoundingClientRect()
        if (r.right > vw + 1 && !scrollerOf(el) && !(el.parentElement && el.parentElement.getBoundingClientRect().right > vw + 1 && !el.parentElement.matches('.shell-main'))) over.push((el.className && typeof el.className === 'string' ? el.className.split(' ')[0] : el.tagName.toLowerCase()) + ':' + Math.round(r.right))
      }
      const small = []
      for (const el of document.querySelectorAll('.shell button, .shell a[href], .shell input, .shell select, .shell [role="button"]')) {
        if (!__qa.visible(el) || el.closest('.sr-only') || el.classList.contains('skip-link')) continue
        const r = el.getBoundingClientRect()
        if (r.bottom < 0 || r.top > innerHeight) continue
        if (r.width < 40 || r.height < 40) small.push((el.getAttribute('aria-label') || __qa.text(el) || el.className).slice(0, 28) + ' ' + Math.round(r.width) + '×' + Math.round(r.height))
      }
      const strip = document.querySelector('.live-dock')
      const sr = strip && strip.getBoundingClientRect()
      if (!document.querySelector('.shell-bar')) return { crashed: true }
      const bar = document.querySelector('.shell-bar').getBoundingClientRect()
      const active = document.querySelector('.shell-bar a[aria-current="page"]')?.getAttribute('href') || (document.querySelector('.shell-bar .nav-more[data-current="true"]') ? 'more' : null)
      return { vw, doc, over: over.slice(0, 8), overCount: over.length, small: [...new Set(small)].slice(0, 10), smallCount: small.length, strip: strip ? { visible: __qa.visible(strip), top: Math.round(sr.top), bottom: Math.round(sr.bottom), text: __qa.text(strip) } : null, barTop: Math.round(bar.top), barH: Math.round(bar.height), active }
    })()`)
    const route = hash.slice(2)
    if (m.crashed) {
      expect(false, `mobile ${route}: app renders`, 'white screen')
      await page.reload()
      continue
    }
    expect(m.doc <= m.vw, `mobile ${route}: no horizontal page overflow`, `layout width=${m.doc}px vs device ${m.vw}px${m.doc > m.vw ? ' (mobile Chrome zooms the whole page out to fit)' : ''}`)
    if (m.overCount) issues.push(`${route}: ${m.overCount} elements past right edge (${m.over.join(', ')})`)
    soft(m.overCount === 0, `mobile ${route}: no element bleeds past viewport`, m.over.join(', '))
    expect(m.active === (inBar ? hash : 'more'), `mobile ${route}: bottom-bar tab marked current`, m.active)
    if (hash === '#/temporizadores') expect(!m.strip, 'mobile deck: live dock hidden (full card shown instead)')
    else {
      expect(m.strip?.visible && /Móvil QA/.test(m.strip.text), `mobile ${route}: active live-timer dock visible`, JSON.stringify(m.strip))
      soft(m.strip && m.strip.bottom <= m.barTop + 1, `mobile ${route}: live dock sits above bottom bar (no overlap)`, `dock.bottom=${m.strip?.bottom} bar.top=${m.barTop}`)
    }
    soft(m.smallCount === 0, `mobile ${route}: tap targets >= 40px`, `${m.smallCount} small: ${m.small.join('; ')}`)
    await page.shot(`mobile-${route}`)
  }
  // tap the dock pause button on a page that does not overflow (reload resets any zoom-out)
  await page.eval(`location.hash = '#/objetivos'`)
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell .live-dock')`, 8000)
  await sleep(300)
  const pw = page.waitResponse('POST', /\/timers\/[^/]+\/pause$/)
  await page.click({ within: 'document', sel: '.live-dock button.live-dock-toggle[aria-label^="Pausar"]' })
  const pr = await pw
  expect(pr?.status === 200, 'mobile: live-dock Pausar button works', `status=${pr?.status}`)
  await page.click({ within: 'document', sel: '.live-dock .live-dock-main' })
  await page.waitFor(`location.hash === '#/temporizadores'`, 3000).catch(() => null)
  const onDeck = await page.eval(`location.hash`)
  expect(onDeck === '#/temporizadores', 'mobile: tapping live dock opens Deck', onDeck)
  const id = await page.mark({ within: 'document', sel: '.timer-card', text: 'Móvil QA' })
  const sw = page.waitResponse('POST', /\/timers\/[^/]+\/stop$/)
  await page.click({ within: page.sel(id), sel: 'button', text: 'Detener' })
  const sr = await sw
  expect(sr?.status === 200, 'mobile: stop timer', `status=${sr?.status}`)
  // mobile dialog fit
  await accountMenu('Ajustes')
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  const dlg = await page.eval(`(() => { const r = document.querySelector('dialog[open]').getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) } })()`)
  expect(dlg.l >= 0 && dlg.r <= MOBILE.width, 'mobile: Settings sheet fits viewport width', JSON.stringify(dlg))
  await closeTopDialog()
  await page.viewport(DESKTOP)
}

async function flowHygiene() {
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell .topbar')`, 8000)
  const outbox = await page.eval(`localStorage.getItem('cw.outbox.v1')`)
  expect(!outbox || outbox === 'null' || outbox === '[]', 'outbox empty at end (nothing stuck pending)', outbox?.slice(0, 200) ?? 'empty')
  const sync = await page.waitFor(`(() => { const s = document.querySelector('.topbar .sync-btn')?.dataset.status; return s && s !== 'syncing' && s })()`, 6000).catch(() => null)
  expect(sync === 'synced', 'sync status reports synced', sync)
  const live = await page.eval(`document.querySelector('.topbar .sync-btn')?.getAttribute('aria-label')`)
  rec('INFO', 'sync status label', live)
}

// ===========================================================================
async function main() {
  mkdirSync(OUT, { recursive: true })
  mkdirSync(DOWNLOADS, { recursive: true })
  if (!existsSync(SERVER_BIN)) throw new Error(`server binary missing: ${SERVER_BIN}`)
  if (!existsSync(join(WEB_DIR, 'index.html'))) throw new Error(`web dist missing: ${WEB_DIR}`)
  console.log(`ChronoWeave interactive QA\n  server ${SERVER_BIN}\n  web    ${WEB_DIR}\n  db     ${TMP}/tracker.db\n  out    ${OUT}\n  timeout scale ×${SCALE}`)
  const serverLog = await startServer()
  makePng(S.png)
  const cdp = await launchChromium()
  trackDownloads(cdp)
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DOWNLOADS, eventsEnabled: true })
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  page = new Page(cdp, sessionId, targetId)
  for (const m of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable', 'DOM.enable']) await page.send(m)
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${qaInit.toString()})()` })
  await page.viewport(DESKTOP)
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })

  const t0 = Date.now()
  await step('00-cors-native-origins', flowCors)
  await step('01-auth', flowAuth)
  await step('02-catalog', flowCatalog)
  await step('03-timers', flowTimers)
  await step('04-register-manual-dial', flowRegister)
  await step('05-calendar', flowCalendar)
  await step('06-journal', flowJournal)
  await step('07-goals', flowGoals)
  await step('08-reports', flowReports)
  await step('09-wear-pair', flowWear)
  await step('10-sheet-dirty-guard', flowSheetGuard)
  await step('11-settings-trash-backup', flowSettings)
  await step('12-logout-clears-focus', flowLogoutFocus)
  await step('13-mobile', flowMobile)
  await step('14-hygiene', flowHygiene)
  await sleep(500)

  flow = 'summary'
  const counts = results.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {})
  const out = { when: new Date().toISOString(), durationMs: Date.now() - t0, base: BASE, counts, results, httpErrors: httpErrors.map((h) => ({ ...h, response: h.response })), consoleErrors, apiLog, undo: S.undo, serverLogTail: serverLog.join('').split('\n').filter((l) => /WARN|ERROR|panick/i.test(l)).slice(-40) }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(out, null, 2))
  console.log(`\n== ${counts.PASS ?? 0} pass · ${counts.FAIL ?? 0} fail · ${counts.WARN ?? 0} warn · ${counts.INFO ?? 0} info in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  console.log(`== HTTP >= 400: ${httpErrors.length}`)
  for (const h of out.httpErrors) console.log(`   [${h.flow}] ${h.method} ${h.url} → ${h.status} req=${h.request ?? ''} res=${h.response ?? ''}`)
  console.log(`== console/page errors: ${consoleErrors.length}`)
  for (const c of consoleErrors) console.log(`   [${c.flow}] ${c.kind}: ${c.text}`)
  console.log(`== results: ${join(OUT, 'results.json')}`)
  return counts.FAIL ? 1 : 0
}

async function cleanup() {
  try {
    chrome?.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  for (const p of [server, ...extraServers]) {
    try {
      p?.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }
  await sleep(400)
  for (const p of extraServers) {
    try {
      if (p.exitCode === null) p.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  try {
    if (server && server.exitCode === null) server.kill('SIGKILL')
  } catch {
    /* ignore */
  }
  if (!flag('keep-db')) rmSync(TMP, { recursive: true, force: true })
  rmSync(`${TMP}-cors`, { recursive: true, force: true })
  if (profile) rmSync(profile, { recursive: true, force: true })
}

process.on('SIGINT', async () => {
  await cleanup()
  process.exit(130)
})

let code = 1
try {
  code = await main()
} catch (e) {
  console.error('FATAL', e)
} finally {
  await cleanup()
  console.log(`cleanup: server stopped, ${flag('keep-db') ? 'kept' : 'removed'} ${TMP}`)
  // results dir listing for convenience
  try {
    console.log(`artifacts: ${readdirSync(OUT).length} files in ${OUT}`)
  } catch {
    /* ignore */
  }
}
process.exit(code)
