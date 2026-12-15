#!/usr/bin/env node
// ChronoWeave — interactive full-stack QA harness (zero npm deps, Node >= 22).
//
//   node tests/e2e/interactive/run_interactive_qa.mjs [--port 14399] [--out DIR] [--chromium /usr/bin/chromium]
//        [--server target/debug/tracker-server] [--web apps/web/dist] [--keep-db]
//
// Boots the real compiled Rust server against a throw-away SQLite DB, drives a
// headless Chromium over the raw DevTools protocol with real mouse / keyboard /
// file-chooser input, and walks every user flow end to end:
//   auth → catalog → concurrent timers → calendar (+ drag/resize/keyboard) →
//   bitácora → goals → reports → Wear OS pairing → theme/trash/backup → mobile.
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
async function startServer() {
  mkdirSync(TMP, { recursive: true })
  const log = []
  server = spawn(SERVER_BIN, [], {
    env: {
      ...process.env,
      TRACKER_BIND: `127.0.0.1:${PORT}`,
      TRACKER_DB_PATH: join(TMP, 'tracker.db'),
      TRACKER_WEB_DIR: WEB_DIR,
      RUST_LOG: process.env.RUST_LOG ?? 'warn,tracker_server=info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', (d) => log.push(String(d)))
  server.stderr.on('data', (d) => log.push(String(d)))
  server.on('exit', (code) => log.push(`[server exited ${code}]`))
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${BASE}/health`)
      if (r.ok) return log
    } catch {
      /* not up yet */
    }
    if (server.exitCode !== null) break
    await sleep(100)
  }
  throw new Error(`server did not become healthy: ${log.join('').slice(-1500)}`)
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
    const t = setTimeout(() => rej(new Error('Chromium did not expose DevTools within 20s')), 20_000)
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
        }, ms),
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
  const end = Date.now() + ms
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
  plan: 'QA Plan bloque',
  logged: 'QA Registro real',
  loggedEdited: 'QA Registro real editado',
  notes: '## Notas QA\n\n- punto con **negrita**\n- enlace [ejemplo](https://example.com)\n\n`código` en línea',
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

const go = async (hash) => {
  await page.click({ within: 'document', sel: `.shell-rail a[href="${hash}"], .shell-bar a[href="${hash}"]` })
  await page.waitFor(`location.hash === ${JSON.stringify(hash)}`, 4000)
  await sleep(350)
}
const closeTopDialog = async () => {
  await page.eval(`(() => { const d = [...document.querySelectorAll('dialog[open]')].pop(); d && d.close() })()`)
  await sleep(200)
}

// ===========================================================================
// Flows
// ===========================================================================
async function flowAuth() {
  await page.goto(`${BASE}/`)
  await page.waitFor(`!!document.querySelector('.auth-card')`, 15_000, 'auth screen')
  expect(true, 'auth screen renders on first visit')
  const probe = await page.waitFor(`(() => { const c = document.querySelector('.server-box .sync-chip'); return c && c.dataset.status !== 'syncing' && c.dataset.status })()`, 8000)
  expect(probe === 'synced', 'server probe chip shows Conectado against same origin', `status=${probe}`)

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
  await page.waitFor(`!!document.querySelector('.shell .topbar')`, 10_000, 'shell')
  expect(true, 'logged-in shell loads after registration')
  const initials = await page.eval(`document.querySelector('.avatar')?.textContent.trim()`)
  expect(initials === 'AQ', 'avatar shows user initials', initials)

  await page.reload()
  const persisted = await page.waitFor(`document.querySelector('.shell .topbar') ? 'shell' : document.querySelector('.auth-card') ? 'auth' : null`, 10_000)
  expect(persisted === 'shell', 'session persists across full reload', persisted)
  const me = await api('GET', '/auth/me')
  expect(me.status === 200 && JSON.stringify(me.body).includes(S.email), 'GET /auth/me returns the registered user', `status=${me.status}`)

  // logout → wrong password → login
  await page.click({ within: 'document', sel: 'button.avatar' })
  const lo = page.waitResponse('POST', /\/auth\/logout$/)
  await page.click({ within: 'document', sel: '.menu button[role="menuitem"]', text: 'Cerrar sesión' })
  const lor = await lo
  expect(lor && lor.status < 300, 'POST /auth/logout succeeds', `status=${lor?.status}`)
  await page.waitFor(`!!document.querySelector('.auth-card')`, 8000, 'auth after logout')
  await page.click({ within: 'document', sel: 'button[role="tab"]', text: 'Iniciar sesión' })
  await page.type({ within: 'document', sel: 'input[type="email"]' }, S.email)
  await page.type({ within: 'document', sel: '#auth-pass' }, 'definitely-wrong')
  const bad = page.waitResponse('POST', /\/auth\/login$/)
  await page.click({ within: 'document', sel: 'form.form-stack button[type="submit"]', text: 'Entrar' })
  const br = await bad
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

async function flowCatalog() {
  await go('#/proyectos')
  await page.waitFor(`!!document.querySelector('.catalog')`, 5000)

  // Client
  await page.click({ within: 'document', sel: '#cat-tab-clients' })
  await page.type({ within: 'document', sel: 'input[placeholder="Nombre de la empresa o persona"]' }, S.client)
  let w = page.waitResponse('POST', /\/api\/v1\/clients$/)
  await page.click({ within: 'document', sel: '#cat-panel form.inline-add button[type="submit"]' })
  let r = await w
  expect(r && r.status < 300, 'POST /clients creates client', `status=${r?.status}`)
  await page.waitFor(`__qa.all({within:'document', sel:'.plain-name', text:${JSON.stringify(S.client)}}).length > 0`, 4000)
  expect(true, 'client row visible in Clientes tab')

  // Project with non-copper (Océano) swatch + client
  await page.click({ within: 'document', sel: '#cat-tab-projects' })
  await page.click({ within: 'document', sel: 'button', text: 'Nuevo proyecto' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input.input' }, S.project)
  await page.click({ sel: 'button.swatch[title="Océano"]' })
  const checked = await page.eval(`document.querySelector('dialog[open] button.swatch[title="Océano"]').getAttribute('aria-checked')`)
  expect(checked === 'true', 'swatch radio Océano becomes aria-checked', checked)
  await page.selectByText({ sel: 'select' }, S.client)
  w = page.waitResponse('POST', /\/api\/v1\/projects$/)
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

  // Task
  await page.click({ within: 'document', sel: '#cat-tab-tasks' })
  await page.type({ within: 'document', sel: `input[placeholder="Nueva tarea en ${S.project}"]` }, S.task)
  w = page.waitResponse('POST', /\/api\/v1\/tasks$/)
  await page.click({ within: 'document', sel: '.task-group form.inline-add button[type="submit"]' })
  r = await w
  expect(r && r.status < 300, 'POST /tasks creates task', `status=${r?.status}`)

  // Tag
  await page.click({ within: 'document', sel: '#cat-tab-tags' })
  await page.type({ within: 'document', sel: 'input[placeholder="Nombre de la etiqueta"]' }, S.tag)
  w = page.waitResponse('POST', /\/api\/v1\/tags$/)
  await page.click({ within: 'document', sel: '#cat-panel form.inline-add button[type="submit"]' })
  r = await w
  expect(r && r.status < 300, 'POST /tags creates tag', `status=${r?.status}`)

  // Quick activity pinned to Wear
  await page.click({ within: 'document', sel: '#cat-tab-quick_activities' })
  await page.click({ within: 'document', sel: 'button', text: 'Nueva actividad' })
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
  const switchOn = await page.eval(`(() => { const row = __qa.all({within:'document', sel:'.plain-row', text:${JSON.stringify(S.quick)}})[0]; return row?.querySelector('input[role="switch"]')?.checked })()`)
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
  await page.waitFor(`!!document.querySelector('.quickstart')`, 5000)
  // Timer 1 from Quick-Start bar with project assigned
  await page.type({ within: 'document', sel: '.quickstart input.input--lg' }, S.timer1)
  await page.click({ within: 'document', sel: '.quickstart button.assign-trigger' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.click({ sel: 'button.pick-row', text: S.project })
  await page.click({ sel: '.sheet-foot button', text: 'Listo' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
  let w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: '.quickstart button.btn-start' })
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status < 300, 'Quick-Start POST /timers/start (timer 1)', `status=${r?.status}`)
  await sleep(900)
  const alive = await page.eval(`!!document.querySelector('.shell .quickstart')`)
  if (!alive) {
    const errs = consoleErrors.filter((c) => c.flow === flow && c.kind === 'pageerror').map((c) => c.text.split('\n')[0])
    const shape = (() => {
      try {
        return Object.keys(JSON.parse(r?.text ?? '{}')).join(',')
      } catch {
        return '?'
      }
    })()
    expect(false, 'app survives starting a timer (no white screen)', `POST /timers/start → ${r?.status} body keys {${shape}} but client expects a bare TimeEntry; React tree unmounted: ${errs.join(' | ')}`)
    await sleep(600) // let the store's 400 ms persist() run, as a real user would
    const cache = await page.eval(`(() => { const c = JSON.parse(localStorage.getItem('cw.cache.v1') || 'null'); return c && (c.timers || []).map(t => Object.keys(t).join(',')) })()`)
    rec('INFO', 'cw.cache.v1 timers after crash', JSON.stringify(cache))
    await page.reload()
    await sleep(1500)
    const afterReload = await page.eval(`!!document.querySelector('.shell .topbar')`)
    expect(afterReload, 'app recovers after a plain reload (no persistent brick)', afterReload ? '' : 'still a blank page: the malformed timer was persisted to localStorage cw.cache.v1 and crashes first render')
    // Test-only workaround so the remaining flows can be exercised against the real server.
    S.shim = true
    const shim = `(() => { if (window.__qaShim) return; window.__qaShim = true; const of = window.fetch; window.fetch = async (...a) => { const r = await of(...a); const url = String(a[0] && a[0].url ? a[0].url : a[0]); if (/\\/api\\/v1\\/timers\\/start(\\?|$)/.test(url) && r.ok) { const j = await r.clone().json().catch(() => null); if (j && j.started && !j.id) return new Response(JSON.stringify(j.started), { status: r.status, headers: { 'Content-Type': 'application/json' } }) } return r } })()`
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: shim })
    await page.eval(`localStorage.removeItem('cw.cache.v1')`)
    await page.reload()
    await page.waitFor(`!!document.querySelector('.shell .quickstart')`, 8000, 'deck after cache clear + shim')
    rec('INFO', 'WORKAROUND ACTIVE', 'cleared cw.cache.v1 and injected a test-only fetch shim unwrapping {started} from POST /timers/start so the remaining flows can run')
    await page.waitFor(`document.querySelectorAll('.timer-card').length === 1`, 5000, 'timer 1 visible after recovery')
  } else {
    const qsCleared = await page.waitFor(`document.querySelector('.quickstart input.input--lg').value === ''`, 3000).catch(() => false)
    soft(qsCleared, 'quick-start input clears after starting')
  }

  // Timer 2 from Quick Activity pill
  w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: 'button.quick-tile', text: S.quick })
  r = await w
  expect(r?.status < 300, 'quick-activity tile POST /timers/start (timer 2)', `status=${r?.status}; body=${r?.postData ?? ''}`)
  await page.waitFor(`document.querySelectorAll('.timer-card').length === 2`, 5000, '2 timer cards')
  const st = [await cardState(S.timer1), await cardState(S.quickDesc)]
  expect(st[0] === 'running' && st[1] === 'running', 'BOTH timers shown running concurrently in the Deck', st.join(','))
  const tiles = await page.eval(`__qa.all({within:'document', sel:'button.quick-tile', text:${JSON.stringify(S.quick)}})[0]?.dataset.state`)
  expect(tiles === 'running', 'quick tile reflects running state')
  const badge = await page.eval(`document.querySelector('.shell-rail .rail-badge')?.textContent`)
  expect(badge === '2', 'rail badge counts 2 active timers', badge)
  const totals = await page.eval(`document.querySelector('.deck-totals')?.innerText`)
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
  const strip = await page.eval(`!!document.querySelector('.live-strip')`)
  rec('INFO', 'live strip hidden on Deck route (by design)', `present=${strip}`)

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
  const todayRows = await page.count({ within: 'document', sel: '.deck-today .entry-row' })
  expect(todayRows >= 2, '"Hoy" list shows stopped entries', `${todayRows}`)
  await page.eval(`document.querySelector('.snackbar-close')?.click()`)
}

async function calBlock(text) {
  return page.mark({ within: 'document', sel: '.cal-block', text }, 5000)
}

async function flowCalendar() {
  const settings = (await api('GET', '/settings')).body
  S.tz = settings?.timezone ?? settings?.settings?.timezone ?? 'UTC'
  const browserTz = await page.eval(`Intl.DateTimeFormat().resolvedOptions().timeZone`)
  expect(S.tz === browserTz, 'new account timezone defaults to the browser timezone', `settings.timezone=${S.tz}; browser=${browserTz} — POST /auth/register body omits "timezone" (RegisterRequest supports it), so the server seeds UTC and every wall-clock time in the UI is shifted`)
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

  // Create planned + logged blocks via editor (times relative to now, today)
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
    await page.click({ sel: '.cw-segments button', text: kind === 'planned' ? 'Planificado' : 'Registrado' })
    await page.setValue({ sel: 'input[type="datetime-local"]', nth: 0 }, wall(s, S.tz))
    await page.setValue({ sel: 'input[type="datetime-local"]', nth: 1 }, wall(e, S.tz))
    const w = page.waitResponse('POST', /\/api\/v1\/entries$/)
    await page.click({ sel: '.editor-actions button[type="submit"]' })
    const r = await w
    if (r) r.text = await page.body(r.requestId)
    let created = null
    try {
      created = JSON.parse(r?.text ?? 'null')
    } catch {
      /* ignore */
    }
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
  if (!(await page.eval(`!!document.querySelector('.shell .topbar')`))) {
    const errs = consoleErrors.filter((x) => x.flow === flow && x.kind === 'pageerror').map((x) => x.text.split('\n')[0])
    let keys = '?'
    try {
      keys = Object.keys(JSON.parse(ur?.text ?? '{}')).join(',')
    } catch {
      /* ignore */
    }
    expect(false, 'editor survives a successful attachment upload (no white screen)', `upload 201 body keys {${keys}} — client AttachmentMeta expects "filename" (types.ts) but server sends "name"; ${errs.join(' | ')}; unsaved description/notes edits lost`)
    const drafts = await page.eval(`localStorage.getItem('cw.drafts.v1')`)
    soft(!!drafts && drafts.includes('negrita'), 'unsaved notes survive the crash as a local draft', drafts ? 'draft kept in cw.drafts.v1' : 'no draft')
    await page.reload()
    await page.waitFor(`!!document.querySelector('.shell .topbar')`, 8000).catch(() => null)
    // Evidence: the same crash hits the Bitácora for this project
    const calAlive = await page.eval(`!!document.querySelector('.shell .calendar')`)
    expect(calAlive, 'calendar still renders after reload (entry with attachment cached)', calAlive ? '' : 'white screen')
    await go('#/bitacora')
    await sleep(1200)
    const jAlive = await page.eval(`!!document.querySelector('.shell .journal')`)
    expect(jAlive, 'Bitácora (default "Todo" view) renders once any entry has an attachment', jAlive ? '' : 'white screen on open: Journal → AttachmentStrip → Thumb crashes on att.filename.split() (Attachments.tsx Thumb)')
    S.attShim = true
    const shim = `(() => { if (window.__qaAttShim) return; window.__qaAttShim = true
      const fix = (v) => { if (Array.isArray(v)) { v.forEach(fix); return v } if (v && typeof v === 'object') { if (typeof v.name === 'string' && v.filename === undefined && ('mime_type' in v || 'sha256' in v)) v.filename = v.name; for (const k in v) fix(v[k]) } return v }
      const of = window.fetch
      window.fetch = async (...a) => { const r = await of(...a); const url = String(a[0] && a[0].url ? a[0].url : a[0]); if (!/\\/api\\/v1\\//.test(url) || !(r.headers.get('content-type') || '').includes('json')) return r; const j = await r.clone().json().catch(() => undefined); if (j === undefined) return r; return new Response(JSON.stringify(fix(j)), { status: r.status, statusText: r.statusText, headers: { 'Content-Type': 'application/json' } }) }
      const open = XMLHttpRequest.prototype.open
      XMLHttpRequest.prototype.open = function (m, u, ...rest) { this.__qaApi = /\\/api\\/v1\\//.test(String(u)); return open.call(this, m, u, ...rest) }
      const d = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')
      Object.defineProperty(XMLHttpRequest.prototype, 'responseText', { configurable: true, get() { const t = d.get.call(this); if (!this.__qaApi || !t) return t; try { return JSON.stringify(fix(JSON.parse(t))) } catch { return t } } })
    })()`
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: shim })
    await page.eval(`localStorage.removeItem('cw.cache.v1')`)
    await page.reload()
    await page.waitFor(`!!document.querySelector('.shell .topbar')`, 8000)
    rec('INFO', 'WORKAROUND ACTIVE', 'injected a test-only fetch/XHR shim copying attachment "name" → "filename" so the remaining flows can run')
    await go('#/calendario')
    await page.click({ within: 'document', sel: '#cal-tab-week' })
    await openBlockEditor(S.logged)
    await editTexts()
  }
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

  // Pointer drag (move +1h at 64 px/h)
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

async function flowJournal() {
  await go('#/bitacora')
  await page.waitFor(`!!document.querySelector('.journal')`, 5000)
  // Default "Todo" view (client-side, last 30 days)
  const todo = await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 5000).catch(() => false)
  expect(todo, 'Bitácora "Todo" view lists the edited entry')
  const todoInfo = await page.eval(`(() => { const li = __qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}})[0]; return li && { strong: li.querySelector('.markdown strong')?.textContent, att: [...li.querySelectorAll('.att-name')].map(e => e.textContent) } })()`)
  expect(todoInfo?.strong === 'negrita' && todoInfo?.att?.includes('qa-attachment.png'), '"Todo" view renders notes Markdown + attachment', JSON.stringify(todoInfo))

  let w = page.waitResponse('GET', /\/projects\/[^/]+\/journal$/)
  await page.click({ within: 'document', sel: '.journal-projects button.cw-chip', text: S.project })
  let r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200, 'project filter → GET /projects/:id/journal 200', `status=${r?.status}`)
  const shown = await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry-title', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 3000).catch(() => false)
  if (!shown) {
    let shape = '?'
    try {
      const j = JSON.parse(r?.text ?? '{}')
      shape = `top-level keys {${Object.keys(j).join(',')}}; days=${j.days?.length}; entries in days=${(j.days ?? []).reduce((a, d) => a + (d.entries?.length ?? 0), 0)}`
    } catch {
      /* ignore */
    }
    const empty = await page.eval(`document.querySelector('.journal .empty-state')?.innerText`)
    const badge = await page.eval(`__qa.all({within:'document', sel:'button[role="tab"]', text:'Archivos'})[0]?.querySelector('.count-badge')?.textContent`)
    expect(false, 'project Bitácora lists the project entries', `server ProjectJournal ${shape}, but api.ts projects.journal() reads top-level "entries"/"attachments" → UI shows "${(empty ?? '').replace(/\n/g, ' ')}" and Archivos badge=${badge}`)
    S.journalShim = true
    const shim = `(() => { if (window.__qaJShim) return; window.__qaJShim = true; const of = window.fetch; window.fetch = async (...a) => { const r = await of(...a); const url = String(a[0] && a[0].url ? a[0].url : a[0]); if (!/\\/api\\/v1\\/projects\\/[^/?]+\\/journal/.test(url) || !r.ok) return r; const j = await r.clone().json().catch(() => null); if (!j || !Array.isArray(j.days) || j.entries) return r; const entries = j.days.flatMap(d => d.entries || []); const attachments = entries.flatMap(e => (e.attachments || []).map(x => ({ ...x, entry_id: x.entry_id || e.id }))); return new Response(JSON.stringify({ ...j, entries, attachments }), { status: r.status, headers: { 'Content-Type': 'application/json' } }) } })()`
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: shim })
    await page.reload()
    await page.waitFor(`!!document.querySelector('.journal')`, 8000)
    rec('INFO', 'WORKAROUND ACTIVE', 'injected a test-only shim flattening ProjectJournal.days[].entries → entries/attachments so the Bitácora project view can be exercised')
    const sel = await page.eval(`__qa.all({within:'document', sel:'.journal-projects button.cw-chip', text:${JSON.stringify(S.project)}})[0]?.getAttribute('aria-pressed')`)
    if (sel !== 'true') await page.click({ within: 'document', sel: '.journal-projects button.cw-chip', text: S.project })
    await page.waitFor(`__qa.all({within:'document', sel:'.journal-entry-title', text:${JSON.stringify(S.loggedEdited)}}).length > 0`, 5000, 'journal entry (shimmed)')
  }
  const info = await page.eval(`(() => {
    const li = __qa.all({within:'document', sel:'.journal-entry', text:${JSON.stringify(S.loggedEdited)}})[0]
    return li && { strong: li.querySelector('.markdown strong')?.textContent, link: li.querySelector('.markdown a')?.href, att: [...li.querySelectorAll('.att-name')].map(e => e.textContent), tags: li.querySelector('.tag-pill')?.textContent, project: li.querySelector('.project-label')?.textContent, quitar: !!li.querySelector('.att-meta .text-btn') }
  })()`)
  expect(info?.strong === 'negrita', 'journal renders Markdown notes', JSON.stringify(info))
  expect(info?.att?.includes('qa-attachment.png'), 'journal shows the uploaded attachment')
  expect(!info?.quitar, 'journal attachments are read-only (no Quitar)')
  soft(info?.tags?.includes(S.tag), 'journal shows entry tag pill', info?.tags)
  const others = await page.texts({ within: 'document', sel: '.journal-entry-title' })
  rec('INFO', 'journal entries listed for project', others.join(' | '))
  const plannedShown = others.includes(S.plan)
  soft(plannedShown, 'planned block appears in project journal (UI has a Planificado pill for it)', plannedShown ? '' : 'server JournalQuery.include_planned defaults to false and the client never sends it, so the "Planificado" pill in Journal.tsx is unreachable in project view')

  // task filter
  const hasTaskSel = await page.eval(`!!__qa.all({within:'document', sel:'.filter-bar select'}).find(s => [...s.options].some(o => o.textContent === ${JSON.stringify(S.task)}))`)
  if (hasTaskSel) {
    const sel = await page.mark({ within: 'document', sel: '.filter-bar select', nth: 0 })
    await page.eval(`(() => { const s = document.querySelector('[data-qa="${sel}"]'); __qa.setValue(s, [...s.options].find(o => o.textContent === ${JSON.stringify(S.task)}).value) })()`)
    await sleep(200)
    const t = await page.texts({ within: 'document', sel: '.journal-entry-title' })
    expect(t.includes(S.loggedEdited) && t.includes(S.quickDesc) && !t.includes(S.timer1), 'task filter keeps only entries of that task (logged block + quick-activity timer), drops project-only timer', t.join(' | '))
    await page.eval(`__qa.setValue(document.querySelector('[data-qa="${sel}"]'), '')`)
  }

  // Files tab + viewer
  await page.click({ within: 'document', sel: 'button[role="tab"]', text: 'Archivos' })
  await page.waitFor(`document.querySelectorAll('.files-grid .file-card').length > 0`, 5000, 'files grid')
  const badge = await page.eval(`__qa.all({within:'document', sel:'button[role="tab"]', text:'Archivos'})[0]?.querySelector('.count-badge')?.textContent`)
  expect(badge === '1', 'Archivos tab badge counts 1 file', badge)
  const card = await page.eval(`document.querySelector('.files-grid .file-card')?.innerText`)
  soft(card?.includes(S.loggedEdited), 'file card links back to its entry description', card?.replace(/\n/g, ' '))
  const dl = page.waitResponse('GET', /\/attachments\/[^/]+\/content$/, 3000)
  await page.click({ within: 'document', sel: '.files-grid .file-card' })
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
}

async function flowGoals() {
  await go('#/objetivos')
  await page.waitFor(`!!document.querySelector('.goals')`, 5000)
  await page.click({ within: 'document', sel: '.page-head button', text: 'Nuevo objetivo' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  await page.type({ sel: 'input[placeholder="Ej.: Escritura profunda"]' }, 'Meta semanal QA')
  const weekly = await page.eval(`__qa.all({sel:'.cw-segments button', text:'Semanal'})[0]?.getAttribute('aria-pressed')`)
  expect(weekly === 'true', 'Semanal is the default period', weekly)
  await page.setValue({ sel: 'input[type="number"]', nth: 0 }, '3')
  await page.setValue({ sel: 'input[type="number"]', nth: 1 }, '0')
  await page.setValue({ sel: 'select', nth: 0 }, 'project')
  await page.selectByText({ sel: 'select', nth: 1 }, S.project)
  const w = page.waitResponse('POST', /\/api\/v1\/goals$/)
  await page.click({ sel: '.sheet-foot button', text: 'Guardar' })
  const r = await w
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
    return { pct: h.querySelector('.ring-pct')?.textContent, actual: h.querySelector('.goal-actual')?.textContent, numbers: h.querySelector('.goal-numbers')?.innerText, pacing: h.querySelector('.pacing-pill')?.innerText, tone: h.querySelector('.pacing-pill')?.dataset.tone, streaks: [...h.querySelectorAll('.streaks strong')].map(s => s.textContent), ringRatio: dash / (2 * Math.PI * r), scope: h.querySelector('.goal-hero-body > p.muted')?.textContent }
  })()`)
  rec('INFO', 'goal hero UI', JSON.stringify(ui))
  const pct = Math.round(Math.min(1, prog?.progress_ratio ?? 0) * 100)
  expect(ui.pct === `${pct}%`, 'ring % label matches API progress_ratio', `${ui.pct} vs ${pct}%`)
  expect(Math.abs(ui.ringRatio - Math.min(1, prog?.progress_ratio ?? 0)) < 0.01, 'ring arc length matches progress ratio', ui.ringRatio.toFixed(3))
  const PACE = { met: 'Cumplido', ahead: 'Adelantado', on_track: 'En ritmo', behind: 'Atrasado' }
  expect(ui.pacing?.includes(PACE[prog?.pacing_status]), 'pacing pill matches API pacing_status', `${ui.pacing} vs ${prog?.pacing_status}`)
  expect(ui.streaks[0] === String(prog?.current_streak) && ui.streaks[1] === String(prog?.best_streak), 'streak numbers match API', ui.streaks.join('/'))
  expect(ui.scope?.includes(S.project), 'goal scope label names the project', ui.scope)
  // sanity check the pacing math: expected_seconds should be within [0,target]
  soft(prog && prog.expected_seconds >= 0 && prog.expected_seconds <= prog.target_seconds, 'expected_seconds within [0, target]', `${prog?.expected_seconds}`)
}

async function flowReports() {
  await go('#/reportes')
  await page.waitFor(`!!document.querySelector('.reports .kpis')`, 5000)
  await page.click({ within: 'document', sel: '.report-filters button', text: 'Últimos 7 días' })
  const p7 = await page.eval(`__qa.all({within:'document', sel:'.report-filters button', text:'Últimos 7 días'})[0].getAttribute('aria-pressed')`)
  expect(p7 === 'true', 'range preset "Últimos 7 días" selectable', p7)
  await page.click({ within: 'document', sel: '.report-filters button', text: 'Esta semana' })
  await page.click({ within: 'document', sel: '.report-filters button', text: '60 min' })
  await sleep(200)
  const kpis = await page.eval(`[...document.querySelectorAll('.kpi')].map(k => ({ label: k.querySelector('.kpi-label')?.innerText.trim(), value: k.querySelector('.kpi-value')?.innerText.trim(), sub: k.querySelector('.kpi-sub')?.innerText.trim() }))`)
  rec('INFO', 'KPI cards @60min', JSON.stringify(kpis))
  expect(kpis.length === 5, '5 KPI cards render', `${kpis.length}`)
  const focus = kpis.find((k) => /Enfoque profundo/.test(k.label ?? ''))
  expect(/1 sesión de 60 min/.test(focus?.sub ?? ''), 'deep-focus @60 min counts the 2h block as 1 session', focus?.sub)
  const plan = kpis.find((k) => /Plan vs real/.test(k.label ?? ''))
  soft(plan && plan.value !== 'Sin plan', 'Plan vs real KPI computes adherence', plan?.value)
  await page.click({ within: 'document', sel: '.report-filters button', text: '25 min' })
  await sleep(200)
  const focus25 = await page.eval(`[...document.querySelectorAll('.kpi')].find(k => /Enfoque profundo/.test(k.innerText))?.querySelector('.kpi-sub')?.innerText`)
  rec('INFO', 'deep-focus @25 min', focus25)

  // server analytics vs client KPI
  const tz = S.tz
  const wk = await page.eval(`document.querySelector('.reports .page-sub')?.textContent`)
  const totalTxt = kpis.find((k) => /Total registrado/.test(k.label ?? ''))?.value
  const [wkFrom, wkTo] = (wk ?? '').match(/\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4}/g) ?? []
  const iso = (d) => (d && d.includes('/') ? d.split('/').reverse().join('-') : d)
  const saBad = await api('GET', `/reports/analytics?from=${encodeURIComponent(new Date(Date.now() - 86400_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}&tz=${encodeURIComponent(tz)}&focus_threshold_mins=60`)
  rec('INFO', 'server /reports/analytics with the client\'s ISO-datetime params', `status=${saBad.status} ${JSON.stringify(saBad.body)}`)
  const sa = await api('GET', `/reports/analytics?from=${iso(wkFrom)}&to=${iso(wkTo)}&deep_work_threshold_seconds=3600`)
  rec('INFO', 'server /reports/analytics (YYYY-MM-DD week)', `status=${sa.status} total_logged=${sa.body?.total_logged_seconds}s planned=${sa.body?.total_planned_seconds}s adherence=${sa.body?.planned_adherence_ratio} entries=${sa.body?.entry_count} focus=${JSON.stringify(sa.body?.focus)}; UI total=${totalTxt} (${wk})`)
  expect(sa.status === 200, 'GET /reports/analytics?from=YYYY-MM-DD 200', `${sa.status}`)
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

  const t0 = Date.now()
  const w = page.waitResponse('GET', /\/reports\/export\.csv/)
  await page.click({ within: 'document', sel: '.reports .page-head button', text: 'CSV' })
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
  await page.click({ within: 'document', sel: '.reports .page-head button', text: 'JSON' })
  const dj = await waitDownload(t1, (x) => /\.json$/.test(x.name ?? ''), 5000)
  soft(dj?.state === 'completed', 'JSON report download completes', JSON.stringify(dj && { name: dj.name, state: dj.state }))
}

async function flowWear() {
  const w = page.waitResponse('POST', /\/auth\/wear-pair\/create$/)
  await page.click({ within: 'document', sel: 'button[aria-label="Vincular reloj Wear OS"]' })
  const r = await w
  if (r) r.text = await page.body(r.requestId)
  expect(r?.status === 200 || r?.status === 201, 'POST /auth/wear-pair/create succeeds', `status=${r?.status}`)
  const code = await page.waitFor(`(() => { const o = document.querySelector('dialog[open] .pair-code'); return o && /^\\d{3} \\d{3}$/.test(o.textContent) && o.textContent })()`, 5000).catch(() => null)
  let apiCode = null
  try {
    apiCode = JSON.parse(r?.text ?? 'null')?.code
  } catch {
    /* ignore */
  }
  expect(!!code && code.replace(' ', '') === apiCode, 'dialog shows the real 6-digit code (grouped 3+3)', `${code} vs api ${apiCode ? apiCode.replace(/\d/g, '•') : null}`)
  const t1 = await page.eval(`document.querySelector('dialog[open] .pair-expiry .cw-timer')?.textContent`)
  await sleep(2200)
  const t2 = await page.eval(`document.querySelector('dialog[open] .pair-expiry .cw-timer')?.textContent`)
  expect(!!t1 && !!t2 && t1 !== t2, 'expiry countdown ticks', `${t1} → ${t2}`)
  const aria = await page.eval(`document.querySelector('dialog[open] .pair-code')?.getAttribute('aria-label')`)
  soft(/^Código \d( \d){5}$/.test(aria ?? ''), 'code has spelled-out aria-label for screen readers')
  const w2 = page.waitResponse('POST', /\/auth\/wear-pair\/create$/)
  await page.click({ sel: '.sheet-foot button', text: 'Generar otro código' })
  const r2 = await w2
  if (r2) r2.text = await page.body(r2.requestId)
  let code2 = null
  try {
    code2 = JSON.parse(r2?.text ?? 'null')?.code
  } catch {
    /* ignore */
  }
  expect(r2?.status < 300 && !!code2, '"Generar otro código" fetches a fresh code', `status=${r2?.status}`)
  // Exchange the fresh code like the watch would (validates it is real)
  const ex = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2, device_name: 'QA Watch' }) })
  const exb = await ex.json().catch(() => null)
  expect(ex.status === 200 && !!exb?.access_token, 'displayed code exchanges for watch tokens (POST /auth/wear-pair/exchange)', `status=${ex.status}`)
  const reuse = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2 }) })
  expect(reuse.status === 401, 'pairing code is single-use (reuse → 401)', `status=${reuse.status}`)
  const stale = await fetch(`${BASE}/api/v1/auth/wear-pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: apiCode }) })
  soft(stale.status === 401, 'previous code invalidated after regenerate (or still valid until expiry)', `status=${stale.status}`)
  await page.click({ sel: '.sheet-foot button', text: 'Cancelar' })
  await page.waitFor(`!document.querySelector('dialog[open]')`, 3000)
}

async function flowSettings() {
  // Theme cycle via top bar
  const seen = []
  for (let i = 0; i < 3; i++) {
    const label = await page.eval(`document.querySelector('.topbar button[aria-label^="Tema:"]')?.getAttribute('aria-label')`)
    const w = page.waitResponse('PUT', /\/api\/v1\/settings$/, 4000)
    await page.click({ within: 'document', sel: '.topbar button[aria-label^="Tema:"]' })
    const r = await w
    await sleep(150)
    const th = await page.eval(`document.documentElement.dataset.theme`)
    const bg = await page.eval(`getComputedStyle(document.body).backgroundColor`)
    seen.push({ from: label, theme: th, bg, put: r?.status ?? 'none' })
  }
  rec('INFO', 'theme toggle cycle', JSON.stringify(seen))
  expect(seen.some((s) => s.theme === 'dark') && seen.some((s) => s.theme === 'light'), 'theme toggle reaches both Dark and Light')
  const bgs = new Set(seen.map((s) => s.bg))
  expect(bgs.size >= 2, 'body background actually changes with theme', [...bgs].join(' / '))
  // Force dark, reload, confirm persisted
  for (let i = 0; i < 3; i++) {
    const lbl = await page.eval(`document.querySelector('.topbar button[aria-label^="Tema:"]').getAttribute('aria-label')`)
    if (lbl.startsWith('Tema: Oscuro')) break
    await page.click({ within: 'document', sel: '.topbar button[aria-label^="Tema:"]' })
    await sleep(300)
  }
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
  await page.click({ within: 'document', sel: '.topbar button[aria-label="Ajustes"]' })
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
  await page.click({ sel: 'button', text: 'Exportar' })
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

async function flowMobile() {
  await page.viewport(MOBILE)
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell')`, 8000)
  await sleep(400)
  const nav = await page.eval(`({ bar: (() => { const b = document.querySelector('.shell-bar'); return b && __qa.visible(b) })(), rail: (() => { const r = document.querySelector('.shell-rail'); return r && __qa.visible(r) })() })`)
  expect(nav.bar && !nav.rail, 'bottom bar visible and rail hidden at 390px', JSON.stringify(nav))
  // start a timer so the live strip exists
  await page.click({ within: 'document', sel: '.shell-bar a[href="#/temporizadores"]' })
  await page.waitFor(`!!document.querySelector('.quickstart')`, 4000)
  await page.type({ within: 'document', sel: '.quickstart input.input--lg' }, 'Móvil QA')
  const w = page.waitResponse('POST', /\/timers\/start$/)
  await page.click({ within: 'document', sel: '.quickstart button.btn-start' })
  const r = await w
  expect(r?.status < 300, 'mobile: start timer from quick-start', `status=${r?.status}`)
  const issues = []
  for (const hash of ['#/temporizadores', '#/calendario', '#/bitacora', '#/objetivos', '#/reportes']) {
    await page.click({ within: 'document', sel: `.shell-bar a[href="${hash}"]` })
    await page.waitFor(`location.hash === ${JSON.stringify(hash)}`, 3000)
    await sleep(450)
    const m = await page.eval(`(() => {
      const vw = ${MOBILE.width}
      const doc = Math.max(document.documentElement.scrollWidth, innerWidth)
      const scrollerOf = el => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return p } return null }
      const over = []
      for (const el of document.querySelectorAll('.shell-main *, .topbar *, .live-strip *, .shell-bar *')) {
        if (!__qa.visible(el)) continue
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
      const strip = document.querySelector('.live-strip')
      const sr = strip && strip.getBoundingClientRect()
      if (!document.querySelector('.shell-bar')) return { crashed: true }
      const bar = document.querySelector('.shell-bar').getBoundingClientRect()
      const active = document.querySelector('.shell-bar a[aria-current="page"]')?.getAttribute('href')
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
    expect(m.active === hash, `mobile ${route}: bottom-bar tab marked aria-current`, m.active)
    if (hash === '#/temporizadores') expect(!m.strip, 'mobile deck: live strip hidden (full card shown instead)')
    else {
      expect(m.strip?.visible && /Móvil QA/.test(m.strip.text), `mobile ${route}: active live-timer strip visible`, JSON.stringify(m.strip))
      soft(m.strip && m.strip.bottom <= m.barTop + 1, `mobile ${route}: live strip sits above bottom bar (no overlap)`, `strip.bottom=${m.strip?.bottom} bar.top=${m.barTop}`)
    }
    soft(m.smallCount === 0, `mobile ${route}: tap targets >= 40px`, `${m.smallCount} small: ${m.small.join('; ')}`)
    await page.shot(`mobile-${route}`)
  }
  // tap the strip pause button on a page that does not overflow (reload resets the zoom-out Reportes caused)
  await page.eval(`location.hash = '#/objetivos'`)
  await page.reload()
  await page.waitFor(`!!document.querySelector('.shell .live-strip')`, 8000)
  await sleep(300)
  const pw = page.waitResponse('POST', /\/timers\/[^/]+\/pause$/)
  await page.click({ within: 'document', sel: '.live-strip button[aria-label="Pausar"]' })
  const pr = await pw
  expect(pr?.status === 200, 'mobile: live-strip Pausar button works', `status=${pr?.status}`)
  await page.click({ within: 'document', sel: '.live-strip .live-strip-main' })
  await page.waitFor(`location.hash === '#/temporizadores'`, 3000).catch(() => null)
  const onDeck = await page.eval(`location.hash`)
  expect(onDeck === '#/temporizadores', 'mobile: tapping live strip opens Deck', onDeck)
  const id = await page.mark({ within: 'document', sel: '.timer-card', text: 'Móvil QA' })
  const sw = page.waitResponse('POST', /\/timers\/[^/]+\/stop$/)
  await page.click({ within: page.sel(id), sel: 'button', text: 'Detener' })
  const sr = await sw
  expect(sr?.status === 200, 'mobile: stop timer', `status=${sr?.status}`)
  // mobile dialog fit
  await page.click({ within: 'document', sel: '.topbar button[aria-label="Ajustes"]' })
  await page.waitFor(`!!document.querySelector('dialog[open]')`, 3000)
  const dlg = await page.eval(`(() => { const r = document.querySelector('dialog[open]').getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) } })()`)
  expect(dlg.l >= 0 && dlg.r <= MOBILE.width, 'mobile: Settings sheet fits viewport width', JSON.stringify(dlg))
  await closeTopDialog()
  await page.viewport(DESKTOP)
}

async function flowHygiene() {
  const outbox = await page.eval(`localStorage.getItem('cw.outbox.v1')`)
  expect(!outbox || outbox === 'null' || outbox === '[]', 'outbox empty at end (nothing stuck pending)', outbox?.slice(0, 200) ?? 'empty')
  const sync = await page.eval(`document.querySelector('.sync-chip')?.dataset.status`)
  expect(sync === 'synced', 'sync chip reports synced', sync)
  const live = await page.eval(`document.querySelector('.sync-chip')?.getAttribute('aria-label')`)
  rec('INFO', 'sync chip label', live)
}

// ===========================================================================
async function main() {
  mkdirSync(OUT, { recursive: true })
  mkdirSync(DOWNLOADS, { recursive: true })
  if (!existsSync(SERVER_BIN)) throw new Error(`server binary missing: ${SERVER_BIN}`)
  if (!existsSync(join(WEB_DIR, 'index.html'))) throw new Error(`web dist missing: ${WEB_DIR}`)
  console.log(`ChronoWeave interactive QA\n  server ${SERVER_BIN}\n  web    ${WEB_DIR}\n  db     ${TMP}/tracker.db\n  out    ${OUT}`)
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
  await step('01-auth', flowAuth)
  await step('02-catalog', flowCatalog)
  await step('03-timers', flowTimers)
  await step('04-calendar', flowCalendar)
  await step('05-journal', flowJournal)
  await step('06-goals', flowGoals)
  await step('07-reports', flowReports)
  await step('08-wear-pair', flowWear)
  await step('09-settings-trash-backup', flowSettings)
  await step('10-mobile', flowMobile)
  await step('11-hygiene', flowHygiene)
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
  try {
    server?.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  await sleep(400)
  try {
    if (server && server.exitCode === null) server.kill('SIGKILL')
  } catch {
    /* ignore */
  }
  if (!flag('keep-db')) rmSync(TMP, { recursive: true, force: true })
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
