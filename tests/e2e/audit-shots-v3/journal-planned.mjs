// Planned blocks in the project Bitácora · checks and screenshots (local mode).
//   node tests/e2e/audit-shots-v3/journal-planned.mjs [--dist DIR] [--chromium PATH]
// Serves DIR (default apps/web/dist) on loopback with a local-mode fixture, drives Chromium
// over CDP and writes journal-planned-*.png plus journal-planned-checks.json next to this
// file. Read-only on DIR. Local mode also exercises the local backend's include_planned.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const DIST = resolve(opt('dist', resolve(HERE, '../../../apps/web/dist')))
const CHROME = opt('chromium', '/usr/bin/chromium')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cdp(exe) {
  const profile = mkdtempSync(join(tmpdir(), 'cw-jp-'))
  const proc = spawn(exe, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const wsUrl = await new Promise((res, rej) => {
    let buf = ''
    const t = setTimeout(() => rej(new Error('no DevTools')), 30_000)
    proc.stderr.on('data', (d) => {
      buf += d
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) (clearTimeout(t), res(m[1]))
    })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)))
  let id = 0
  const pending = new Map()
  const listeners = new Set()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString())
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result)
    } else for (const l of listeners) l(msg)
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const m = ++id
      pending.set(m, { res, rej })
      ws.send(JSON.stringify({ id: m, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const waitFor = (pred, ms) =>
    new Promise((res, rej) => {
      const l = (msg) => pred(msg) && (clearTimeout(t), listeners.delete(l), res(msg))
      const t = setTimeout(() => (listeners.delete(l), rej(new Error('timeout'))), ms)
      listeners.add(l)
    })
  return {
    send,
    waitFor,
    async close() {
      ws.close()
      proc.kill()
      await sleep(400)
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ttf': 'font/ttf' }
function serve() {
  return new Promise((res) => {
    const server = createServer((req, reply) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      if (path.endsWith('/auth/providers')) {
        reply.setHeader('Content-Type', 'application/json')
        return reply.end(JSON.stringify({ google_enabled: false, email_enabled: true }))
      }
      let file = resolve(DIST, '.' + path)
      if (!file.startsWith(DIST + sep) && file !== DIST) return reply.writeHead(403), reply.end()
      if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html')
      reply.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' })
      reply.end(readFileSync(file))
    })
    server.listen(0, '127.0.0.1', () => res({ server, url: `http://127.0.0.1:${server.address().port}/` }))
  })
}

// Local mode, Bitácora scoped to one project: logged work today and yesterday,
// a planned block earlier today and four upcoming planned blocks.
function fixture(theme) {
  localStorage.clear()
  localStorage.setItem('cw.theme', theme)
  const now = Date.now()
  const iso = (t) => new Date(t).toISOString()
  const updated_at = iso(now)
  const H = 3_600_000
  const projects = [
    { name: 'Diseño editorial', id: 'p0', color: '#315F4B', archived: false, pinned: true, updated_at },
    { name: 'Estudio', id: 'p1', color: '#165879', archived: false, pinned: true, updated_at },
  ]
  const tasks = [{ id: 't0', project_id: 'p0', name: 'Maquetación', completed: false, archived: false, updated_at }]
  const entries = []
  const add = (desc, start, end, kind = 'logged', extra = {}) =>
    entries.push({ id: 'e' + entries.length, description: desc, project_id: 'p0', task_id: null, notes: '', tag_ids: [], kind, state: 'completed', start_time: iso(start), end_time: iso(end), segments: [{ started_at: iso(start), ended_at: iso(end) }], created_at: iso(start), updated_at: iso(start), attachments: [], ...extra })
  const q = 900_000
  const base = Math.floor(now / q) * q
  add('Revisión de pruebas de imprenta', base - 3 * H, base - 1.5 * H, 'logged', { task_id: 't0', notes: 'Cambié el **interlineado** del capítulo 2.' })
  add('Bloque de maquetación', base - 5 * H, base - 4 * H, 'planned', { task_id: 't0', notes: 'Objetivo: cerrar la retícula.' })
  add('Correcciones de portada', base - 26 * H, base - 24.5 * H)
  add('Reunión con la editorial', base + 22 * H, base + 23 * H, 'planned', { notes: 'Llevar muestras impresas.' })
  add('Bloque de maquetación', base + 46 * H, base + 48 * H, 'planned', { task_id: 't0' })
  add('Revisión final de pliegos', base + 70 * H, base + 71.5 * H, 'planned')
  add('Entrega a imprenta', base + 120 * H, base + 121 * H, 'planned')
  localStorage.setItem('cw.mode', '"local"')
  localStorage.setItem('cw.ui.v1', JSON.stringify({ 'journal.project': 'p0' }))
  localStorage.setItem('cw.local.v1', JSON.stringify({ entries, projects, tasks, quick_activities: [], goals: [], tags: [] }))
}

const checks = []
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`)
}

const { send, waitFor, close } = await cdp(CHROME)
const { server, url } = await serve()
try {
  for (const [W, H] of [
    [390, 844],
    [1440, 900],
  ])
    for (const theme of ['light', 'dark']) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      const call = (m, p) => send(m, p, sessionId)
      const errors = []
      const run = async (expression) => {
        const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
        if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
        return r.result.value
      }
      await call('Page.enable')
      await call('Runtime.enable')
      const onErr = (m) => {
        if (m.sessionId !== sessionId) return false
        if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.text)
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '))
        return false
      }
      waitFor(onErr, 600_000).catch(() => undefined)
      await call('Emulation.setDeviceMetricsOverride', { width: W, height: H, mobile: W < 600, deviceScaleFactor: 1 })
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await call('Page.addScriptToEvaluateOnNewDocument', { source: `sessionStorage.getItem('cw-jp') || (sessionStorage.setItem('cw-jp', '1'), (${fixture})(${JSON.stringify(theme)}))` })
      const loaded = waitFor((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 20_000)
      await call('Page.navigate', { url: `${url}?local#/bitacora` })
      await loaded
      await run('document.fonts.ready.then(()=>true)')
      await sleep(1500)
      const tag = `${W}-${theme}`
      const shot = async (name) => {
        await sleep(450)
        const { data } = await call('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(HERE, `journal-planned-${name}${name ? '-' : ''}${tag}.png`), Buffer.from(data, 'base64'))
      }
      const state = `(()=>{
        const sec=document.querySelector('.journal-upcoming'), days=document.querySelector('.journal-days')
        const titles=(root,sel)=>root?[...root.querySelectorAll(sel)].map(e=>e.textContent):[]
        const pl=[...document.querySelectorAll('.journal-days .journal-entry[data-kind=planned]')].map(li=>{const cs=getComputedStyle(li);return {bg:cs.backgroundColor,border:cs.borderTopStyle+'/'+cs.borderInlineStartStyle,pill:li.querySelector('.journal-planned-pill')?.innerText.replace(/\\s+/g,' ').trim()}})
        const firstDay=days?.querySelector('.journal-day')
        const b=sec?.getBoundingClientRect()
        return {scope:document.querySelector('.journal-project-name')?.textContent,up:titles(sec,'.journal-entry-title'),upH:b?Math.round(b.height):0,sum:sec?.querySelector('.journal-upcoming-sum')?.textContent,toggle:sec?.querySelector('.journal-upcoming-toggle')?.getAttribute('aria-expanded'),firstDay:titles(firstDay,'.journal-entry-title'),pl,overflow:document.scrollingElement.scrollWidth>innerWidth+1}
      })()`
      let s = await run(state)
      check(`${tag} project scope from local backend`, s.scope === 'Diseño editorial', s.scope)
      check(`${tag} upcoming group: soonest two of four, collapsed`, s.up.join('|') === 'Reunión con la editorial|Bloque de maquetación' && s.toggle === 'false', s)
      check(`${tag} upcoming total labelled as not counted`, /planificado en 4 bloques · no suma al tiempo registrado/.test((s.sum ?? '').replace(/\s+/g, ' ')), s.sum)
      check(`${tag} today's work leads the timeline with the earlier plan in its day`, s.firstDay[0] === 'Revisión de pruebas de imprenta' && s.firstDay.includes('Bloque de maquetación'), s.firstDay)
      check(`${tag} past planned entry outlined with label`, s.pl.length === 1 && s.pl[0].border === 'dashed/dashed' && /rgba\(0, 0, 0, 0\)/.test(s.pl[0].bg) && s.pl[0].pill?.endsWith('Planificado'), s.pl)
      check(`${tag} no horizontal overflow`, !s.overflow)
      // Recent work stays reachable: the first logged entry starts within the first viewport.
      const top = await run(`Math.round(document.querySelector('.journal-days .journal-entry')?.getBoundingClientRect().top ?? 1e6)`)
      check(`${tag} first timeline entry starts within the first viewport`, top < H, `top=${top}px, upcoming=${s.upH}px`)
      await shot('')
      await run(`document.querySelector('.journal-days .journal-entry[data-kind=planned]').scrollIntoView({block:'center'})`)
      await shot('timeline')
      await run(`document.querySelector('.journal-upcoming').scrollIntoView({block:'start'})`)
      await run(`document.querySelector('.journal-upcoming-toggle').click()`)
      await sleep(300)
      s = await run(state)
      check(`${tag} «Ver 2 más» expands to all four`, s.up.length === 4 && s.toggle === 'true', s.up)
      await shot('expanded')
      // Opening a future planned block uses the shared editor.
      await run(`document.querySelectorAll('.journal-upcoming .journal-upcoming-row')[3].click()`)
      await sleep(700)
      const ed = await run(`(()=>{const d=document.querySelector('dialog[open]');return d&&{pill:d.querySelector('.state-pill')?.innerText.replace(/\\s+/g,' '),desc:d.querySelector('input[placeholder="¿En qué trabajaste?"]')?.value}})()`)
      check(`${tag} shared editor opens a future planned block`, ed?.desc === 'Entrega a imprenta' && /Planificado/.test(ed?.pill ?? ''), ed)
      await shot('editor')
      await run(`document.querySelector('dialog[open]').close()`)
      await sleep(400)
      await run(`document.querySelector('.journal-filters-btn').click()`)
      await sleep(700)
      await shot('filters')
      await run(`[...document.querySelectorAll('dialog[open] label.journal-switch')].find(l=>l.innerText.includes('planificados')).querySelector('input').click()`)
      await sleep(200)
      await run(`[...document.querySelectorAll('dialog[open] .sheet-foot button')].find(b=>b.innerText.includes('Ver')).click()`)
      await sleep(600)
      s = await run(state)
      const hidden = await run(`({n:document.querySelectorAll('.journal-entry[data-kind=planned]').length,badge:document.querySelector('.journal-filters-btn .count-badge')?.textContent,pref:JSON.parse(localStorage.getItem('cw.ui.v1')||'{}')['journal.planned']})`)
      check(`${tag} switch hides planned and is remembered`, hidden.n === 0 && s.up.length === 0 && hidden.badge === '1' && hidden.pref === false, hidden)
      await call('Page.reload', {})
      await sleep(1800)
      const after = await run(`document.querySelectorAll('.journal-entry[data-kind=planned]').length`)
      check(`${tag} hidden choice survives reload`, after === 0, after)
      await shot('hidden')
      check(`${tag} no console errors`, errors.length === 0, errors)
      await send('Target.closeTarget', { targetId })
    }
} finally {
  server.close()
  await close()
}
writeFileSync(join(HERE, 'journal-planned-checks.json'), JSON.stringify(checks, null, 2))
const failed = checks.filter((c) => !c.ok).length
console.log(`\n${checks.length - failed} pass · ${failed} fail`)
process.exit(failed ? 1 : 0)
