// Milestone 2 review fixes · targeted checks and screenshots.
//   node tests/e2e/audit-shots-v3/capture.mjs [--dist DIR] [--chromium PATH]
// Serves DIR (default apps/web/dist) on loopback with a local-mode fixture, drives Chromium
// over CDP and writes PNGs plus checks.json next to this file. Read-only on DIR.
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
const CHROME = opt('chromium', `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- CDP
async function cdp(exe) {
  const profile = mkdtempSync(join(tmpdir(), 'cw-v3-'))
  const proc = spawn(exe, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const wsUrl = await new Promise((res, rej) => {
    let buf = ''
    const t = setTimeout(() => rej(new Error('no DevTools')), 20_000)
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

// Runs in the page before the app: local mode with two timers, four favourites, entries and goals.
function fixture(theme) {
  localStorage.clear()
  localStorage.setItem('cw.theme', theme)
  if (!location.search.includes('local')) return
  const now = Date.now()
  const iso = (t) => new Date(t).toISOString()
  const updated_at = iso(now)
  const names = ['Diseño editorial', 'Estudio', 'Administración', 'Lectura']
  const colors = ['#315F4B', '#165879', '#943B20', '#765000']
  const projects = names.map((name, i) => ({ name, id: 'p' + i, color: colors[i], archived: false, pinned: true, updated_at }))
  const quick_activities = ['Revisar prototipo', 'Curso de fotografía', 'Organizar recibos', 'Leer un capítulo'].map((name, i) => ({ ...projects[i], id: 'q' + i, name, description: name, project_id: 'p' + i, tag_ids: [], sort_order: i }))
  const entries = []
  const add = (i, start, end, state = 'completed', kind = 'logged', desc) => {
    const a = quick_activities[i]
    entries.push({ id: 'e' + entries.length, description: desc ?? a.name, quick_activity_id: a.id, project_id: a.project_id, notes: '', tag_ids: [], kind, state, start_time: iso(start), end_time: state === 'completed' ? iso(end) : null, segments: [{ started_at: iso(start), ended_at: end ? iso(end) : null }], created_at: iso(start), updated_at, attachments: [] })
  }
  for (let d = 0; d < 7; d++) {
    const t = new Date()
    t.setDate(t.getDate() - d)
    const s = t.setHours(8, 0, 0, 0)
    add(d % 4, s, s + 5400000)
    add((d + 1) % 4, s + 7200000, s + 10800000)
    add(d % 4, s, s + 7200000, 'completed', 'planned')
  }
  // Short blocks today (item 9): 30 s and 10 min, plus a normal one next to them.
  const t = new Date()
  const noon = t.setHours(13, 0, 0, 0)
  add(2, noon, noon + 30_000, 'completed', 'logged', 'Llamada breve')
  add(3, noon + 10 * 60_000, noon + 20 * 60_000, 'completed', 'logged', 'Nota rápida')
  add(1, noon, noon + 3_600_000, 'completed', 'logged', 'Bloque normal')
  add(0, now - 4800000, null, 'running')
  add(1, now - 2400000, now - 600000, 'paused')
  const goals = names.slice(0, 3).map((name, i) => ({ id: 'g' + i, name, scope: { type: 'project', id: 'p' + i }, period: 'weekly', target_seconds: [36000, 18000, 7200][i], archived: false, updated_at }))
  localStorage.setItem('cw.mode', '"local"')
  localStorage.setItem('cw.local.v1', JSON.stringify({ entries, projects, quick_activities, goals, tags: [{ id: 'tag', name: 'Personal', archived: false, updated_at }] }))
}

// ---------------------------------------------------------------- run
const checks = []
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`)
}

const { send, waitFor, close } = await cdp(CHROME)
const { server, url } = await serve()
try {
  async function page(width, height, theme, query = 'local', fontScale = 1) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const call = (m, p) => send(m, p, sessionId)
    const run = async (expression) => {
      const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }
    await call('Page.enable')
    await call('Emulation.setDeviceMetricsOverride', { width, height, mobile: width < 600, deviceScaleFactor: 1 })
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `(${fixture})(${JSON.stringify(theme)})` })
    const loaded = waitFor((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 15000)
    await call('Page.navigate', { url: `${url}?${query}` })
    await loaded
    await run('document.fonts.ready.then(()=>true)')
    // Large text: scale the root size (all type tokens are rem) after the app is up.
    if (fontScale !== 1) await run(`document.documentElement.style.fontSize='${fontScale * 100}%'`)
    await sleep(700)
    const tag = `${width}-${theme}${fontScale !== 1 ? '-text' + fontScale * 100 : ''}`
    const shot = async (name) => {
      await sleep(450)
      const { data } = await call('Page.captureScreenshot', { format: 'png' })
      const file = join(HERE, `${name}-${tag}.png`)
      writeFileSync(file, Buffer.from(data, 'base64'))
      return file
    }
    const key = async (k, code = k, vk = 27) => {
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk })
      await sleep(250)
    }
    const tap = async (x, y) => {
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
      await sleep(250)
    }
    const clickSel = async (sel) => {
      const r = await run(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e=>e.offsetWidth);if(!e)return null;const b=e.getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]})()`)
      if (!r) throw Error('no element ' + sel)
      await tap(r[0], r[1])
    }
    const button = async (label) => run(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim().includes(${JSON.stringify(label)})&&b.offsetWidth).click()`)
    const done = () => send('Target.closeTarget', { targetId })
    return { run, shot, key, tap, clickSel, button, done, tag, call }
  }

  const fabState = `(()=>{const f=document.querySelector('.shell-main .cw-fab');if(!f)return null;const b=f.getBoundingClientRect();return {yield:f.dataset.yield||'',x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height),vis:getComputedStyle(f).visibility}})()`
  // Interactive controls inside main whose box intersects the FAB's current box.
  const underFab = `(()=>{const f=document.querySelector('.shell-main .cw-fab');if(!f||getComputedStyle(f).visibility==='hidden')return [];const r=f.getBoundingClientRect();const m=document.querySelector('.shell-main');const mr=m.getBoundingClientRect();return [...m.querySelectorAll('a[href],button,input,select,textarea,[role=button],[role=slider]')].filter(e=>e!==f&&!f.contains(e)&&e.offsetWidth).filter(e=>{const b=e.getBoundingClientRect();const top=Math.max(b.top,mr.top),bot=Math.min(b.bottom,mr.bottom);return b.right>r.left&&b.left<r.right&&bot>r.top&&top<r.bottom}).map(e=>(e.getAttribute('aria-label')||e.innerText||e.className).slice(0,40))})()`

  for (const [W, H] of [
    [390, 844],
    [320, 640],
  ])
    for (const theme of ['light', 'dark']) {
      // ---- item 4 + item 3 (normal text) on Deck
      let p = await page(W, H, theme)
      const nav = await p.run(`(()=>{const b=document.querySelector('.shell-bar');return {items:[...b.querySelectorAll(':scope > .nav-item')].map(e=>e.innerText.split('\\n').pop()),cols:getComputedStyle(b).gridTemplateColumns,overflow:b.scrollWidth>b.clientWidth}})()`)
      check(`[3] ${p.tag} normal text: five destinations, no Más`, nav.items.length === 5 && !nav.items.includes('Más'), nav)
      const labelsFit = await p.run(`[...document.querySelectorAll('.shell-bar > .nav-item .nav-label')].every(l=>l.scrollWidth<=l.parentElement.clientWidth+1)`)
      check(`[3] ${p.tag} labels not clipped`, labelsFit)
      let fab = await p.run(fabState)
      let under = await p.run(underFab)
      const topbarClash = `(()=>{const f=document.querySelector('.shell-main .cw-fab');if(!f||f.dataset.yield!=='dock')return [];const r=f.getBoundingClientRect();return [...document.querySelectorAll('.topbar button, .topbar .topbar-route')].filter(e=>e.offsetWidth).filter(e=>{const b=e.getBoundingClientRect();return b.right>r.left+1&&b.left<r.right-1&&b.bottom>r.top&&b.top<r.bottom}).map(e=>e.getAttribute('aria-label')||e.innerText)})()`
      await p.shot('deck')
      check(`[4] ${p.tag} Deck initial: no control under the FAB`, under.length === 0, { fab, under })
      check(`[4] ${p.tag} Deck initial: docked FAB clear of top-bar controls`, (await p.run(topbarClash)).length === 0, await p.run(topbarClash))
      check(`[4] ${p.tag} FAB keeps its accessible name`, (await p.run(`document.querySelector('.shell-main .cw-fab > span:not(.cw-icon)').textContent.trim()`)) === 'Iniciar')
      await p.run(`document.querySelector('.shell-main').scrollTo(0,1e6)`)
      await sleep(700)
      fab = await p.run(fabState)
      under = await p.run(underFab)
      check(`[4] ${p.tag} end of Deck: FAB floats again with nothing under it`, under.length === 0 && fab.yield === '', { fab, under })
      await p.shot('deck-end')
      await p.run(`document.querySelector('.shell-main').scrollTo(0,0)`)
      await sleep(700)

      // ---- item 5: composer → Registro brings the dial into view
      await p.clickSel('.deck-fab')
      await sleep(700)
      await p.shot('composer')
      // clean sheet: Escape closes immediately (item 2)
      await p.key('Escape')
      check(`[2] ${p.tag} clean composer closes on Escape`, !(await p.run(`!!document.querySelector('dialog[open]')`)))
      await sleep(400)
      await p.clickSel('.deck-fab')
      await sleep(700)
      await p.button('Registro')
      await sleep(1200)
      const dial = await p.run(`(()=>{const body=document.querySelector('dialog[open] .sheet-body').getBoundingClientRect();const hs=[...document.querySelectorAll('dialog[open] [role=slider]')].map(h=>{const b=h.getBoundingClientRect();return [Math.round(b.top),Math.round(b.bottom)]});const st=document.querySelector('dialog[open] .cw-dial__stage');const sb=st?st.getBoundingClientRect():null;return {body:[Math.round(body.top),Math.round(body.bottom)],handles:hs,stage:sb&&[Math.round(sb.top),Math.round(sb.bottom),Math.round(sb.width)],mode:document.querySelector('dialog[open] .cw-dial-field')?.dataset.mode}})()`)
      const inView = dial.handles.length === 2 && dial.handles.every(([t, b]) => t >= dial.body[0] - 1 && b <= dial.body[1] + 1)
      check(`[5] ${p.tag} Registro: both dial handles inside the sheet body`, inView, dial)
      await p.shot('composer-registro')
      // ---- item 2: dirty guard on segmented change (no input event) via Escape ×2 and backdrop
      check(`[2] ${p.tag} modality change marks the composer dirty`, (await p.run(`document.querySelector('dialog[open] form').dataset.dirty`)) === 'true')
      await p.key('Escape')
      let st = await p.run(`({open:!!document.querySelector('dialog[open]'),guard:!!document.querySelector('dialog[open] .sheet-guard')})`)
      check(`[2] ${p.tag} dirty composer: Escape keeps it open and shows the guard`, st.open && st.guard, st)
      await p.key('Escape')
      st = await p.run(`({open:!!document.querySelector('dialog[open]'),guard:!!document.querySelector('dialog[open] .sheet-guard')})`)
      check(`[2] ${p.tag} dirty composer: second Escape still guarded (not force-closed)`, st.open && st.guard, st)
      await p.run(`document.querySelector('dialog[open] .sheet-body').scrollTop=0`)
      await p.shot('composer-guard')
      await p.button('Seguir editando')
      await p.tap(W / 2, 8) // backdrop above the bottom sheet
      st = await p.run(`({open:!!document.querySelector('dialog[open]'),guard:!!document.querySelector('dialog[open] .sheet-guard')})`)
      check(`[2] ${p.tag} dirty composer: backdrop press keeps it open and shows the guard`, st.open && st.guard, st)
      await p.button('Descartar cambios')
      check(`[2] ${p.tag} guard “Descartar cambios” closes the sheet`, !(await p.run(`!!document.querySelector('dialog[open]')`)))
      await p.done()

      // ---- item 4 on Goals + item 2 on GoalForm (segmented, revert → clean)
      p = await page(W, H, theme)
      await p.run(`location.hash='#/objetivos'`)
      await sleep(1600)
      fab = await p.run(fabState)
      under = await p.run(underFab)
      check(`[4] ${p.tag} Goals initial: no control under the FAB`, under.length === 0, { fab, under })
      await p.shot('goals')
      await p.clickSel('.goals .cw-fab')
      await sleep(700)
      await p.button('Mensual')
      await p.key('Escape')
      st = await p.run(`({open:!!document.querySelector('dialog[open]'),guard:!!document.querySelector('dialog[open] .sheet-guard')})`)
      check(`[2] ${p.tag} GoalForm period change guarded on Escape`, st.open && st.guard, st)
      await p.button('Seguir editando')
      await p.button('Semanal')
      await p.key('Escape')
      check(`[2] ${p.tag} GoalForm reverted to initial closes on Escape`, !(await p.run(`!!document.querySelector('dialog[open]')`)))
      await p.done()

      // ---- item 3 at 200 % text
      p = await page(W, H, theme, 'local', 2)
      await sleep(600)
      const nav2 = await p.run(`(()=>{const b=document.querySelector('.shell-bar');return {items:[...b.querySelectorAll(':scope > .nav-item')].map(e=>e.innerText.split('\\n').pop()),clipped:[...b.querySelectorAll(':scope > .nav-item .nav-label')].filter(l=>l.scrollWidth>l.parentElement.clientWidth+1).map(l=>l.innerText),barOverflow:b.scrollWidth>b.clientWidth+1}})()`)
      check(`[3] ${p.tag} 200% text: trailing destinations move to Más, nothing clipped`, nav2.items.includes('Más') && !nav2.clipped.length && !nav2.barOverflow, nav2)
      await p.shot('nav')
      await p.clickSel('.shell-bar .nav-more')
      await sleep(700)
      const sheet = await p.run(`(()=>{const d=document.querySelector('dialog[open]');return d&&{title:d.querySelector('h2').innerText,links:[...d.querySelectorAll('.nav-more-list a')].map(a=>a.innerText.trim())}})()`)
      check(`[3] ${p.tag} Más opens a labelled sheet with the overflow`, sheet && sheet.title === 'Más secciones' && sheet.links.length === 5 - (nav2.items.length - 1), sheet)
      await p.shot('nav-more')
      await p.run(`[...document.querySelectorAll('dialog[open] .nav-more-list a')].pop().click()`)
      await sleep(900)
      const cur = await p.run(`(()=>{const m=document.querySelector('.shell-bar .nav-more');return {hash:location.hash,current:m?.dataset.current,sr:m?.innerText}})()`)
      check(`[3] ${p.tag} overflowed current route marks Más as selected`, cur.current === 'true', cur)
      await p.shot('nav-current')
      await p.done()
    }

  // ---- item 3 stability: no measure/re-render loop (count renders of the bar over 2 s)
  {
    const p = await page(390, 844, 'light')
    const n = await p.run(`new Promise(r=>{let n=0;const o=new MutationObserver(m=>n+=m.length);o.observe(document.querySelector('.shell-bar'),{subtree:true,childList:true,attributes:true});setTimeout(()=>{o.disconnect();r(n)},2000)})`)
    check('[3] 390 bar settles (no measure/re-render loop)', n < 4, `${n} mutations in 2 s`)
    await p.done()
  }

  // ---- items 1, 8, 11 on the expanded inline composer (1440) + item 9 on the week grid
  {
    const p = await page(1440, 900, 'light')
    await p.button('Registro')
    await sleep(500)
    // Collision at 264 px (item 11): narrow the field, the default 1 h range overlaps handles.
    await p.run(`document.querySelector('.quickstart .cw-dial-field').style.inlineSize='264px'`)
    await sleep(400)
    const geo = await p.run(`(()=>{const st=document.querySelector('.quickstart .cw-dial__stage');const off=document.querySelector('.quickstart [role=slider][data-offset=true]');const ob=off?.getBoundingClientRect();const nums=[...st.querySelectorAll('.cw-dial__numeral')].map(n=>n.getBoundingClientRect()).filter(b=>ob&&b.right>ob.left&&b.left<ob.right&&b.bottom>ob.top&&b.top<ob.bottom);return {side:Math.round(st.getBoundingClientRect().width),offset:!!off,collisions:nums.length}})()`)
    check('[11] dial at 264 px: offset handle does not cover numerals', geo.side === 264 && geo.collisions === 0, geo)
    await p.run(`document.querySelector('.quickstart .cw-dial-field').scrollIntoView({block:'center'})`)
    await p.shot('dial-264')
    await p.run(`document.querySelector('.quickstart .cw-dial-field').style.inlineSize=''`)
    // Invert the range through Manual (item 8), then check slider bounds and first key press.
    await p.run(`[...document.querySelectorAll('.quickstart .cw-dial-toggle button')].find(b=>b.innerText.includes('Manual')).click()`)
    await sleep(300)
    await p.run(`(()=>{const [s,e]=document.querySelectorAll('.quickstart input[type=datetime-local]');const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;const start=s.value;const d=new Date(start);d.setHours(d.getHours()-2);const pad=n=>String(n).padStart(2,'0');const v=d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+'T'+pad(d.getHours())+':'+pad(d.getMinutes());set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await sleep(300)
    await p.run(`[...document.querySelectorAll('.quickstart .cw-dial-toggle button')].find(b=>b.innerText.includes('Reloj')).click()`)
    await sleep(400)
    const aria = await p.run(`[...document.querySelectorAll('.quickstart [role=slider]')].map(h=>({n:h.getAttribute('aria-label'),now:+h.getAttribute('aria-valuenow'),min:+h.getAttribute('aria-valuemin'),max:+h.getAttribute('aria-valuemax')}))`)
    check('[8] inverted range: aria-valuenow within [min,max] for both handles', aria.length === 2 && aria.every((a) => a.now >= a.min && a.now <= a.max), aria)
    const before = aria.find((a) => a.n === 'Inicio').now
    await p.run(`document.querySelector('.quickstart [role=slider][data-end=start]').focus()`)
    await p.key('ArrowDown', 'ArrowDown', 40)
    const after = await p.run(`+document.querySelector('.quickstart [role=slider][data-end=start]').getAttribute('aria-valuenow')`)
    check('[8] first ArrowDown on inverted start moves by 1 min (no jump)', Math.abs(after - before) <= 1, { before, after })
    const count = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.length`)
    await p.run(`document.querySelector('.quickstart button[type=submit]').click()`)
    await sleep(500)
    const err = await p.run(`document.querySelector('.quickstart .form-error')?.innerText||''`)
    const count2 = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.length`)
    check('[1] QuickStart Registrar with invalid range is blocked by validateRange', !!err && count2 === count, { err, count, count2 })
    await p.shot('quickstart-invalid')

    // Item 9: week grid blocks
    await p.run(`location.hash='#/calendario'`)
    await sleep(1200)
    await p.button('Semana').catch(() => undefined)
    await sleep(800)
    const blocks = await p.run(`[...document.querySelectorAll('.cal-block')].filter(b=>/Llamada breve|Nota rápida|Bloque normal/.test(b.getAttribute('aria-label'))).map(b=>({l:b.getAttribute('aria-label').split(',')[0],h:Math.round(b.getBoundingClientRect().height),w:Math.round(b.getBoundingClientRect().width),left:b.style.left,micro:b.dataset.micro}))`)
    const rows = await p.run(`[...document.querySelectorAll('.cal-compact-row')].map(r=>({t:r.querySelector('.cal-compact-name').textContent,h:Math.round(r.getBoundingClientRect().height)}))`)
    const call = blocks.find((b) => b.l === 'Llamada breve')
    const note = blocks.find((b) => b.l === 'Nota rápida')
    check('[9] short blocks render at true height (3 px min)', call && note && call.h <= 4 && note.h >= 9 && note.h <= 12, blocks)
    check('[9] short blocks keep a ≥48 px agenda row', rows.some((r) => r.t.includes('Llamada breve') && r.h >= 48) && rows.some((r) => r.t.includes('Nota rápida') && r.h >= 48), rows)
    await p.run(`[...document.querySelectorAll('.cal-block')].find(b=>/Bloque normal/.test(b.getAttribute('aria-label'))).scrollIntoView({block:'center'})`)
    await p.shot('week-short-blocks')
    // Drag a normal block down one hour (64 px) and check the stored start moved.
    const target = await p.run(`(()=>{const b=[...document.querySelectorAll('.cal-block')].find(b=>/Bloque normal/.test(b.getAttribute('aria-label')));const r=b.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`)
    const startBefore = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.find(e=>e.description==='Bloque normal').start_time`)
    await p.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: target[0], y: target[1], button: 'left', clickCount: 1 })
    for (let i = 1; i <= 8; i++) await p.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target[0], y: target[1] + i * 8, button: 'left', buttons: 1 })
    await p.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target[0], y: target[1] + 64, button: 'left', clickCount: 1 })
    await sleep(1200)
    const startAfter = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.find(e=>e.description==='Bloque normal').start_time`)
    check('[9] drag still moves a normal block (+60 min)', Date.parse(startAfter) - Date.parse(startBefore) === 3_600_000, { startBefore, startAfter })
    // Resize via the bottom handle (+15 min).
    const h2 = await p.run(`(()=>{const b=[...document.querySelectorAll('.cal-block')].find(b=>/Bloque normal/.test(b.getAttribute('aria-label')));const r=b.querySelector('.cal-handle--bottom').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`)
    const endBefore = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.find(e=>e.description==='Bloque normal').end_time`)
    await p.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: h2[0], y: h2[1], button: 'left', clickCount: 1 })
    for (let i = 1; i <= 4; i++) await p.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: h2[0], y: h2[1] + i * 4, button: 'left', buttons: 1 })
    await p.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: h2[0], y: h2[1] + 16, button: 'left', clickCount: 1 })
    await sleep(1200)
    const endAfter = await p.run(`JSON.parse(localStorage.getItem('cw.local.v1')).entries.find(e=>e.description==='Bloque normal').end_time`)
    check('[9] resize still changes the end of a normal block (+15 min)', Date.parse(endAfter) - Date.parse(endBefore) === 900_000, { endBefore, endAfter })
    await p.done()
  }

  // ---- item 10: tablists (auth + editor notes)
  {
    const p = await page(1440, 900, 'light', 'ok')
    await sleep(600)
    const tabs = `[...document.querySelectorAll('.auth-tabs [role=tab]')].map(t=>[t.innerText.trim(),t.getAttribute('aria-selected'),t.tabIndex,document.activeElement===t])`
    check('[10] auth tabs roving tabIndex', JSON.stringify((await p.run(tabs)).map((t) => t[2])) === '[0,-1]', await p.run(tabs))
    await p.run(`document.querySelector('.auth-tabs [role=tab][aria-selected=true]').focus()`)
    await p.key('ArrowRight', 'ArrowRight', 39)
    let t = await p.run(tabs)
    check('[10] auth ArrowRight selects and focuses “Crear cuenta”', t[1][1] === 'true' && t[1][3] && t[1][2] === 0, t)
    await p.key('Home', 'Home', 36)
    t = await p.run(tabs)
    check('[10] auth Home returns to the first tab', t[0][1] === 'true' && t[0][3], t)
    await p.key('End', 'End', 35)
    t = await p.run(tabs)
    check('[10] auth End jumps to the last tab', t[1][1] === 'true' && t[1][3], t)
    await p.done()
    const q = await page(1440, 900, 'light')
    await q.run(`document.querySelector('.today-main')?.click()`)
    await sleep(700)
    const nt = `[...document.querySelectorAll('dialog[open] .mini-tabs [role=tab]')].map(t=>[t.innerText.trim(),t.getAttribute('aria-selected'),t.tabIndex,document.activeElement===t])`
    await q.run(`document.querySelector('dialog[open] .mini-tabs [role=tab][aria-selected=true]').focus()`)
    await q.key('ArrowLeft', 'ArrowLeft', 37)
    const n2 = await q.run(nt)
    check('[10] editor notes ArrowLeft wraps to “Vista previa” with roving tabIndex', n2[1][1] === 'true' && n2[1][3] && n2[0][2] === -1, n2)
    // EntryEditor dirty via AssignPicker-free path: kind segmented change.
    await q.run(`[...document.querySelectorAll('dialog[open] .cw-segments button')].find(b=>b.innerText.includes('Planificado')).click()`)
    await sleep(200)
    await q.key('Escape')
    const ed = await q.run(`({open:!!document.querySelector('dialog[open]'),guard:!!document.querySelector('dialog[open] .sheet-guard'),dirty:document.querySelector('dialog[open] form.editor')?.dataset.dirty})`)
    check('[2] EntryEditor kind change is dirty and guarded on Escape', ed.open && ed.guard && ed.dirty === 'true', ed)
    await q.done()
  }
} finally {
  server.close()
  await close()
}
writeFileSync(join(HERE, 'checks.json'), JSON.stringify(checks, null, 2))
const failed = checks.filter((c) => !c.ok).length
console.log(`\n${checks.length - failed} pass · ${failed} fail`)
process.exit(failed ? 1 : 0)
