import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function cdpDriver(exe) {
  if (typeof WebSocket === 'undefined') throw new Error('global WebSocket unavailable (need Node >= 22)')
  const profile = mkdtempSync(join(tmpdir(), 'cw-audit-'))
  const proc = spawn(
    exe,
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
    proc.stderr.on('data', (d) => {
      buf += d
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) {
        clearTimeout(t)
        res(m[1])
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(t)
      rej(new Error(`Chromium exited (${code}): ${buf.slice(-300)}`))
    })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('CDP socket failed'))
  })
  let id = 0
  const pending = new Map(),
    listeners = new Set()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString())
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result)
    } else for (const l of listeners) l(msg)
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const msgId = ++id
      pending.set(msgId, { res, rej })
      ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const waitFor = (pred, ms) =>
    new Promise((res, rej) => {
      const t = setTimeout(() => {
        listeners.delete(l)
        rej(new Error('timeout waiting for page load'))
      }, ms)
      const l = (msg) => {
        if (pred(msg)) {
          clearTimeout(t)
          listeners.delete(l)
          res(msg)
        }
      }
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
const OUT = dirname(fileURLToPath(import.meta.url)),
  DIST = resolve(OUT, '../../../apps/web/dist')
let mode
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.ttf': 'font/ttf',
}
function serveDist() {
  return new Promise((res) => {
    const server = createServer((req, reply) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      if (path.endsWith('/auth/providers')) {
        if (mode === 'offline') return reply.destroy()
        if (mode === 'ok') {
          reply.setHeader('Content-Type', 'application/json')
          return reply.end(JSON.stringify({ google_enabled: false, email_enabled: true }))
        }
      }
      let file = resolve(DIST, '.' + path)
      if (!file.startsWith(DIST + sep) && file !== DIST) {
        reply.writeHead(403)
        return reply.end()
      }
      if (!existsSync(file) || statSync(file).isDirectory())
        file = existsSync(join(file, 'index.html')) ? join(file, 'index.html') : join(DIST, 'index.html')
      reply.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' })
      reply.end(readFileSync(file))
    })
    server.listen(0, '127.0.0.1', () => res({ server, url: `http://127.0.0.1:${server.address().port}/` }))
  })
}
function fixture(theme) {
  localStorage.clear()
  localStorage.setItem('cw.theme', theme)
  if (location.search !== '?local') return
  const now = Date.now(),
    iso = (t) => new Date(t).toISOString(),
    updated_at = iso(now)
  const names = ['Diseño editorial', 'Estudio', 'Administración', 'Lectura'],
    colors = ['#315F4B', '#165879', '#943B20', '#765000']
  const projects = names.map((name, i) => ({
    name,
    id: 'p' + i,
    color: colors[i],
    archived: false,
    pinned: true,
    updated_at,
  }))
  const quick_activities = [
    'Revisar prototipo',
    'Curso de fotografía',
    'Organizar recibos',
    'Leer un capítulo',
  ].map((name, i) => ({
    ...projects[i],
    id: 'q' + i,
    name,
    description: name,
    project_id: 'p' + i,
    tag_ids: [],
    sort_order: i,
  }))
  const entries = []
  function add(i, start, end, state = 'completed', kind = 'logged') {
    const a = quick_activities[i],
      id = 'e' + entries.length
    entries.push({
      id,
      description: a.name,
      quick_activity_id: a.id,
      project_id: a.project_id,
      notes: 'Revisión del capítulo y próximos pasos.',
      tag_ids: ['tag'],
      kind,
      state,
      start_time: iso(start),
      end_time: state === 'completed' ? iso(end) : null,
      segments: [{ started_at: iso(start), ended_at: end ? iso(end) : null }],
      created_at: iso(start),
      updated_at,
      attachments:
        id === 'e0'
          ? [
              {
                id: 'pdf',
                entry_id: id,
                name: 'Notas de revisión.pdf',
                filename: 'Notas de revisión.pdf',
                size_bytes: 81920,
                content_type: 'application/pdf',
                created_at: updated_at,
              },
            ]
          : [],
    })
  }
  for (let d = 0; d < 7; d++) {
    let t = new Date()
    t.setDate(t.getDate() - d)
    let s = t.setHours(8, 0, 0, 0)
    add(d % 4, s, s + 5400000)
    add((d + 1) % 4, s + 7200000, s + 10800000)
    add(d % 4, s, s + 7200000, 'completed', 'planned')
  }
  add(0, now - 4800000, null, 'running')
  add(1, now - 2400000, now - 600000, 'paused')
  const goals = names
    .slice(0, 3)
    .map((name, i) => ({
      id: 'g' + i,
      name,
      scope: { type: 'project', id: 'p' + i },
      period: 'weekly',
      target_seconds: [36000, 18000, 7200][i],
      archived: false,
      updated_at,
    }))
  localStorage.setItem('cw.mode', '"local"')
  localStorage.setItem(
    'cw.local.v1',
    JSON.stringify({
      entries,
      projects,
      quick_activities,
      goals,
      tags: [{ id: 'tag', name: 'Personal', archived: false, updated_at }],
    }),
  )
}
const { send, waitFor, close } = await cdpDriver('/usr/bin/chromium')
const { server, url } = await serveDist()
try {
  for (const [width, height] of [
    [390, 844],
    [1440, 900],
  ])
    for (const theme of ['dark', 'light']) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      const call = (m, p) => send(m, p, sessionId)
      const run = async (expression) => {
        const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
        if (r.exceptionDetails) throw Error(r.exceptionDetails.exception.description)
        return r.result.value
      }
      await call('Page.enable')
      await call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        mobile: width === 390,
        deviceScaleFactor: 1,
      })
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + fixture + ')("' + theme + '")' })
      const shot = async (name) => {
        await sleep(550)
        await run('document.fonts.ready.then(()=>true)')
        const metrics = await run(
          `[document.documentElement.dataset.theme,document.body.scrollWidth,...[...document.querySelectorAll('.shell-bar a:first-child,.shell-bar a:first-child span,.shell-rail a:first-of-type,.topbar,.timer-card,.quick-grid,.live-strip,.cw-sheet[open],.auth-card,#google-hint,.goal-hero,.cal-scroll,.heatmap,.report-filters,.shell-main,.deck-pin,.quickstart')].filter(e=>e.offsetWidth).map(e=>[e.className||e.textContent.slice(0,10),...[e.getBoundingClientRect().x,e.getBoundingClientRect().y,e.offsetWidth,e.offsetHeight,e.scrollWidth].map(Math.round)])]`,
        )
        console.log(width, theme, name, JSON.stringify(metrics))
        if (metrics[0] !== theme) throw Error('theme')
        const { data } = await call('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(OUT, name + '-' + width + '-' + theme + '.png'), Buffer.from(data, 'base64'))
      }
      for (mode of ['html', 'offline', 'ok', 'local']) {
        const loaded = waitFor((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 15000)
        await call('Page.navigate', { url: url + '?' + mode })
        await loaded
        await shot(mode === 'local' ? 'deck' : 'auth-' + mode)
      }
      const route = async (hash) => {
        await run("location.hash='#/" + hash + "'")
        await sleep(250)
        await run('window.scrollTo(0,0)')
      }
      const click = async (selector) => run('document.querySelector(' + JSON.stringify(selector) + ').click()')
      const scroll = async (selector) =>
        run('document.querySelector(' + JSON.stringify(selector) + ').scrollIntoView({block:"start"})')
      if (width === 390) {
        await run('window.scrollTo(0,480)')
        await shot('active')
      }
      {
        await scroll('.quick-grid')
        await shot('favorites')
      }
      await route('calendario')
      await click('#cal-tab-week')
      await sleep(250)
      await run("document.querySelector('.cal-scroll').scrollTop=448")
      await shot('week')
      if (width === 390) {
        await run('window.scrollTo(0,390)')
        await shot('grid')
      }
      await run("[...document.querySelectorAll('button')].find(b=>b.innerText.includes('Plan y real')).click()")
      await run("document.querySelector('.cal-scroll').scrollTop=448")
      await shot('split')
      await route('bitacora')
      await click('.journal-projects button:nth-child(2)')
      await shot('journal')
      await run("[...document.querySelectorAll('button')].find(b=>b.innerText.includes('Archivos')).click()")
      await shot('files')
      await click('.journal-projects button:nth-child(3)')
      await sleep(350)
      await run("[...document.querySelectorAll('button')].find(b=>b.innerText.includes('Archivos')).click()")
      await shot('pdf')
      await route('objetivos')
      await shot('goals')
      if (width === 390) {
        await scroll('.goal-grid')
        await shot('cards')
      }
      await route('reportes')
      await shot('reports')
      if (width === 390) {
        await scroll('.kpis')
        await shot('kpis')
      }
      for (const [name, sel] of [
        ['bars', '#daily-title'],
        ['heat', '.heatmap-wrap'],
        ['breakdown', '.report-split'],
      ]) {
        await scroll(sel)
        await shot(name)
      }
      await route('proyectos')
      await shot('catalog')
      await click('[aria-label="Ajustes"]')
      await shot('settings')
      await run('document.querySelector("dialog[open]").close()')
      await sleep(250)
      await click('[aria-label="Vincular reloj Wear OS"]')
      await shot('wear')
      await send('Target.closeTarget', { targetId })
    }
} finally {
  server.close()
  await close()
}
