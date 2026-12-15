#!/usr/bin/env node
// ChronoWeave visual & design-contract audit (zero dependencies, Node >= 20).
//
//   node tests/e2e/visual_audit.mjs                      # static checks + built dist if present
//   node tests/e2e/visual_audit.mjs --url http://127.0.0.1:5173
//   node tests/e2e/visual_audit.mjs --static-only
//
// Static guardrails (always run) enforce DESIGN.md: no purple-family tints,
// no billing/rate copy, every var(--cw-*) defined, CSS + tokens.ts in step
// with the DESIGN.md colour ledger, no gradients or endless animation.
//
// Browser checks run when Playwright or a Chromium/Chrome binary is available
// (Playwright first, raw DevTools protocol otherwise): 1440x900, 1024x768 and
// 390x844 in light and dark, asserting zero console errors, zero horizontal
// overflow and the resolved theme. Screenshots land in tests/e2e/artifacts/.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2)
const flag = name => argv.includes(`--${name}`)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
if (flag('help')) {
  console.log(`Usage: node tests/e2e/visual_audit.mjs [--url URL] [--src DIR] [--dist DIR] [--out DIR]
       [--chromium PATH] [--static-only] [--require-browser] [--settle MS] [--json-report FILE]`)
  process.exit(0)
}
const SRC = resolve(opt('src', join(ROOT, 'apps/web/src')))
const DIST = resolve(opt('dist', join(ROOT, 'apps/web/dist')))
const OUT = resolve(opt('out', join(HERE, 'artifacts')))
const DESIGN = join(ROOT, 'DESIGN.md')
const TOKENS_CSS = join(SRC, 'styles/m3-expressive.css')
const TOKENS_TS = join(SRC, 'styles/tokens.ts')
const LIVE_URL = opt('url', process.env.CW_WEB_URL)
const SETTLE_MS = Number(opt('settle', '900'))

// ---------------------------------------------------------------------------
// Result bookkeeping
// ---------------------------------------------------------------------------
const rows = []
let section = ''
const record = (status, check, detail = '') => {
  rows.push({ section, check, status, detail: String(detail) })
  if (status === 'FAIL' || status === 'WARN') console.log(`  [${status}] ${section} :: ${check}${detail ? ` — ${detail}` : ''}`)
}
const check = (cond, name, detail = '') => (record(cond ? 'PASS' : 'FAIL', name, detail), Boolean(cond))
const warn = (cond, name, detail = '') => (record(cond ? 'PASS' : 'WARN', name, detail), Boolean(cond))
const preview = (list, n = 3) => list.slice(0, n).join('; ') + (list.length > n ? ` (+${list.length - n} more)` : '')

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------
const TEXT_EXT = new Set(['.css', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.html', '.svg', '.json', '.md'])
function walk(dir, exts = TEXT_EXT) {
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) out.push(...walk(p, exts))
    else if (exts.has(extname(name).toLowerCase())) out.push(p)
  }
  return out
}
const rel = p => relative(ROOT, p).split(sep).join('/')
const read = p => readFileSync(p, 'utf8')

/** Blank out comments but keep line numbers stable. */
function stripComments(text, ext) {
  const blank = m => m.replace(/[^\n]/g, ' ')
  let t = text.replace(/\/\*[\s\S]*?\*\//g, blank)
  if (ext !== '.css') t = t.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, p1) => p1 + blank(m.slice(p1.length)))
  if (ext === '.html' || ext === '.svg') t = t.replace(/<!--[\s\S]*?-->/g, blank)
  return t
}
function lineHits(text, re) {
  const hits = []
  text.split('\n').forEach((line, i) => {
    if (/cw-audit-allow/.test(line)) return
    for (const m of line.matchAll(re)) hits.push({ line: i + 1, match: m[0] })
  })
  return hits
}

// ---------------------------------------------------------------------------
// Colour maths
// ---------------------------------------------------------------------------
function hexToRgb(hex) {
  let h = hex.replace('#', '')
  if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map(c => c + c).join('')
  if (h.length === 8) h = h.slice(0, 6)
  if (!/^[0-9a-f]{6}$/i.test(h)) return null
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16))
}
function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min
  if (d === 0) return [0, 0, l]
  const s = d / (1 - Math.abs(2 * l - 1))
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  h = (h * 60 + 360) % 360
  return [h, s, l]
}
/** Purple family: hue 255–335°, visibly saturated, not near-black/white. */
const isVioletRgb = rgb => { const [h, s, l] = rgbToHsl(rgb); return h >= 255 && h <= 335 && s >= 0.12 && l > 0.08 && l < 0.97 }
const isVioletHex = hex => { const rgb = hexToRgb(hex); return rgb ? isVioletRgb(rgb) : false }

// ---------------------------------------------------------------------------
// Static checks
// ---------------------------------------------------------------------------
const BANNED_HEX = ['#8b5cf6', '#7c3aed', '#a855f7', '#6d28d9', '#9333ea', '#a78bfa', '#c084fc', '#c4b5fd', '#ddd6fe',
  '#ede9fe', '#5b21b6', '#4c1d95', '#7e22ce', '#6b21a8', '#d8b4fe', '#e9d5ff', '#c482bd', '#6750a4', '#d0bcff', '#eaddff']
const BANNED_WORDS = /\b(purple|violet|lavender|lilac|mauve|fuchsia|indigo|plum|orchid|amethyst)\b/gi
const BILLING = /\b(billable|non-billable|billing|bill rate|hourly[ -]rates?|rates? per hour|per[- ]hour rate|invoices?|invoic(?:e|ing)|earnings|revenue|facturable|facturaci[oó]n|facturar|tarifas?(?: por hora)?|precio por hora|cobrar|cobro)\b|\$\s*\/\s*h(?:r|our)?\b|€\s*\/\s*h\b/gi

function scanPalette(files, label) {
  section = `palette:${label}`
  if (!files.length) return record('SKIP', 'files present', 'none found')
  const hexHits = [], wordHits = [], hueHits = []
  for (const f of files) {
    const ext = extname(f)
    if (ext === '.md' || f.endsWith('package-lock.json')) continue
    const text = stripComments(read(f), ext)
    for (const h of lineHits(text, /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi)) {
      const lower = h.match.toLowerCase()
      if (BANNED_HEX.includes(lower)) hexHits.push(`${rel(f)}:${h.line} ${h.match}`)
      else if (isVioletHex(lower)) hueHits.push(`${rel(f)}:${h.line} ${h.match}`)
    }
    for (const h of lineHits(text, /\b(?:rgba?|hsla?)\([^)]*\)/gi)) {
      const nums = h.match.match(/-?[\d.]+/g)?.map(Number) ?? []
      let violet = false
      if (/^hsl/i.test(h.match) && nums.length >= 3) {
        const [hue, s, l] = nums
        violet = hue >= 255 && hue <= 335 && s >= 12 && l > 8 && l < 97
      } else if (nums.length >= 3) violet = isVioletRgb(nums.slice(0, 3))
      if (violet) hueHits.push(`${rel(f)}:${h.line} ${h.match}`)
    }
    for (const h of lineHits(text, BANNED_WORDS)) wordHits.push(`${rel(f)}:${h.line} ${h.match}`)
  }
  check(hexHits.length === 0, 'no banned violet hexes (#8b5cf6, #7c3aed, #a855f7…)', preview(hexHits))
  check(hueHits.length === 0, 'no purple-family colours by hue (255–335°)', preview(hueHits))
  check(wordHits.length === 0, 'no purple/violet/lavender colour keywords', preview(wordHits))
}

function scanBilling(files, label) {
  section = `copy:${label}`
  if (!files.length) return record('SKIP', 'files present', 'none found')
  const hits = []
  for (const f of files) {
    const ext = extname(f)
    if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.html', '.json'].includes(ext) || f.endsWith('package-lock.json')) continue
    for (const h of lineHits(stripComments(read(f), ext), BILLING)) hits.push(`${rel(f)}:${h.line} "${h.match}"`)
  }
  check(hits.length === 0, 'no billing / hourly-rate UI strings', preview(hits))
}

function parseBlock(css, selectorRe) {
  const m = css.match(selectorRe)
  if (!m) return null
  let depth = 0, i = css.indexOf('{', m.index), start = i + 1
  for (; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}' && --depth === 0) break
  }
  const vars = {}
  for (const d of css.slice(start, i).matchAll(/(--cw-[\w-]+)\s*:\s*([^;]+);/g)) vars[d[1]] = d[2].trim()
  return vars
}

function parseLedger(md) {
  const ledger = {}
  const start = md.indexOf('### Color ledger')
  if (start < 0) return ledger
  for (const line of md.slice(start).split('\n').slice(1)) {
    if (line.startsWith('#')) break
    const m = line.match(/^\|\s*([a-z][a-z-]+)\s*\|\s*(#[0-9A-Fa-f]{6})\s*\|\s*(#[0-9A-Fa-f]{6})\s*\|/)
    if (m) ledger[m[1]] = { light: m[2].toUpperCase(), dark: m[3].toUpperCase() }
  }
  return ledger
}
const camel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase())

function tokenContract() {
  section = 'tokens'
  if (!check(existsSync(TOKENS_CSS), 'm3-expressive.css exists', rel(TOKENS_CSS))) return
  const css = read(TOKENS_CSS)
  const light = parseBlock(css, /:root\s*,\s*\[data-theme="light"\]\s*\{/) ?? parseBlock(css, /:root\s*\{/) ?? {}
  const darkOwn = parseBlock(css, /(?:^|\n)\s*(?::root)?\[data-theme="dark"\]\s*\{/) ?? {}
  const dark = { ...light, ...darkOwn }
  check(Object.keys(light).length > 0, 'light token block parsed', `${Object.keys(light).length} vars`)
  check(Object.keys(darkOwn).length > 0, 'dark token block parsed', `${Object.keys(darkOwn).length} vars`)

  // Every var(--cw-*) referenced anywhere in the app must be defined.
  const defined = new Set([...Object.keys(light), ...Object.keys(darkOwn)])
  for (const f of walk(SRC, new Set(['.css']))) for (const d of read(f).matchAll(/(--cw-[\w-]+)\s*:/g)) defined.add(d[1])
  const missing = []
  for (const f of walk(SRC, new Set(['.css', '.ts', '.tsx', '.js', '.jsx']))) {
    const text = stripComments(read(f), extname(f))
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(/var\(\s*(--cw-[\w-]+)(\$\{)?/g)) {
        // `var(--cw-project-${key})` is a template prefix: at least one defined token must extend it.
        const ok = m[2] ? [...defined].some(d => d.startsWith(m[1]) && d.length > m[1].length) : defined.has(m[1])
        if (!ok) missing.push(`${rel(f)}:${i + 1} ${m[1]}${m[2] ? '…' : ''}`)
      }
    })
  }
  check(missing.length === 0, 'every var(--cw-*) reference is defined in m3-expressive.css', preview(missing))

  if (!existsSync(DESIGN)) return record('SKIP', 'DESIGN.md ledger', 'DESIGN.md missing')
  const ledger = parseLedger(read(DESIGN))
  check(Object.keys(ledger).length >= 50, 'DESIGN.md colour ledger parsed', `${Object.keys(ledger).length} roles`)
  const drift = []
  for (const [role, v] of Object.entries(ledger)) {
    const l = (light[`--cw-${role}`] ?? '').toUpperCase(), d = (dark[`--cw-${role}`] ?? '').toUpperCase()
    if (l !== v.light) drift.push(`light --cw-${role}=${l || 'missing'} (ledger ${v.light})`)
    if (d !== v.dark) drift.push(`dark --cw-${role}=${d || 'missing'} (ledger ${v.dark})`)
  }
  check(drift.length === 0, 'CSS colours match DESIGN.md ledger in both themes', preview(drift))
  const ledgerViolet = Object.entries(ledger).filter(([, v]) => isVioletHex(v.light) || isVioletHex(v.dark)).map(([k]) => k)
  check(ledgerViolet.length === 0, 'ledger itself is free of purple-family roles', ledgerViolet.join(', '))

  if (existsSync(TOKENS_TS)) {
    const ts = read(TOKENS_TS)
    const tsDrift = []
    const grab = (theme, key, block) => {
      const scope = ts.slice(ts.indexOf(`export const ${block}`))
      const themeAt = scope.search(new RegExp(`["']?${theme}["']?\\s*:\\s*\\{`))
      if (themeAt < 0) return ''
      const body = scope.slice(themeAt, scope.indexOf('}', themeAt))
      return (body.match(new RegExp(`["']?${key}["']?\\s*:\\s*["'](#[0-9A-Fa-f]{6})["']`))?.[1] ?? '').toUpperCase()
    }
    for (const [role, v] of Object.entries(ledger)) {
      const isSwatch = role.startsWith('project-')
      const key = isSwatch ? role.slice('project-'.length) : camel(role)
      const block = isSwatch ? 'projectSwatches' : 'colors'
      for (const theme of ['light', 'dark']) {
        const got = grab(theme, key, block)
        if (got !== v[theme]) tsDrift.push(`${block}.${theme}.${key}=${got || 'missing'} (ledger ${v[theme]})`)
      }
    }
    check(tsDrift.length === 0, 'tokens.ts colors/projectSwatches match ledger', preview(tsDrift))
  } else record('SKIP', 'tokens.ts parity', 'tokens.ts missing')

  const shapes = { none: 0, xs: 4, sm: 8, md: 12, lg: 16, 'lg-plus': 20, xl: 28, 'xl-plus': 32, xxl: 48, full: 9999 }
  const badShape = Object.entries(shapes).filter(([k, px]) => parseFloat(light[`--cw-shape-${k}`]) !== px).map(([k]) => k)
  check(badShape.length === 0, '--cw-shape-* scale matches DESIGN.md', badShape.join(', '))
  const motion = { 'spatial-fast': 200, spatial: 360, 'spatial-slow': 500, 'effect-fast': 120, effect: 200, 'effect-slow': 300 }
  const badMotion = Object.entries(motion).filter(([k, ms]) => !(light[`--cw-${k}`] ?? '').startsWith(`${ms}ms`)).map(([k]) => k)
  check(badMotion.length === 0, 'motion token durations match DESIGN.md', badMotion.join(', '))
}

function cssGuardrails() {
  section = 'css-guardrails'
  const files = [...walk(SRC, new Set(['.css', '.tsx', '.ts'])), ...walk(join(DIST, 'assets'), new Set(['.css']))]
  if (!files.length) return record('SKIP', 'files present', 'none found')
  const grad = [], infinite = [], glow = []
  for (const f of files) {
    const text = stripComments(read(f), extname(f))
    for (const h of lineHits(text, /\b(?:repeating-)?(?:linear|radial|conic)-gradient\(/g)) grad.push(`${rel(f)}:${h.line}`)
    for (const h of lineHits(text, /animation(?:-iteration-count)?\s*:[^;]*\binfinite\b/g)) infinite.push(`${rel(f)}:${h.line}`)
    for (const h of lineHits(text, /(?:text-shadow|filter)\s*:[^;]*(?:\d{2,}px|drop-shadow)/g)) glow.push(`${rel(f)}:${h.line}`)
  }
  check(grad.length === 0, 'no gradients', preview(grad))
  check(infinite.length === 0, 'no endless animations (never pulse forever)', preview(infinite))
  warn(glow.length === 0, 'no glow / neon shadows', preview(glow))
  if (existsSync(TOKENS_CSS)) {
    const css = read(TOKENS_CSS)
    check(/prefers-reduced-motion:\s*reduce/.test(css), 'reduced-motion handling present')
    check(/forced-colors:\s*active/.test(css), 'forced-colors handling present')
    check(/outline:\s*3px solid var\(--cw-focus\)/.test(css) && /outline-offset:\s*2px/.test(css), '3px focus ring with 2px gap')
    check(/min-block-size:\s*44px/.test(css), '44px minimum targets declared')
  }
}

function distChecks() {
  section = 'dist'
  if (!existsSync(DIST)) return record('SKIP', 'apps/web/dist built', 'run `npm run build` in apps/web to enable')
  const index = join(DIST, 'index.html')
  if (!check(existsSync(index), 'dist/index.html exists')) return
  const html = read(index)
  check(/<html[^>]*\blang=/.test(html), '<html lang> set')
  check(/name="viewport"/.test(html), 'viewport meta present')
  warn(/data-theme/.test(html), 'pre-paint theme script sets data-theme', 'avoid flash of wrong theme')
  const js = walk(DIST, new Set(['.js']))
  const leak = js.filter(f => /\b(?:sk_live_|AIza[0-9A-Za-z_-]{30}|-----BEGIN [A-Z ]*PRIVATE KEY)/.test(read(f))).map(rel)
  check(leak.length === 0, 'bundle contains no secrets', preview(leak))
  const total = js.reduce((n, f) => n + statSync(f).size, 0)
  warn(total < 1_500_000, 'JS bundle < 1.5 MB', `${(total / 1024).toFixed(0)} KiB`)
}

// ---------------------------------------------------------------------------
// Browser checks
// ---------------------------------------------------------------------------
const VIEWPORTS = [[1440, 900], [1024, 768], [390, 844]]
const THEMES = ['light', 'dark']
const sleep = ms => new Promise(r => setTimeout(r, ms))

const PREPAINT = theme => `(() => {
  try { localStorage.setItem('cw-theme', ${JSON.stringify(theme)}); localStorage.setItem('theme_mode', ${JSON.stringify(theme)}) } catch {}
  const apply = () => document.documentElement && document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})
  apply(); document.addEventListener('DOMContentLoaded', apply)
})()`

// `W` is the requested viewport width: mobile emulation widens innerWidth to fit overflowing content.
const PROBE = W => `(() => {
  const W = ${W}
  const de = document.documentElement, body = document.body
  const offenders = []
  if (de.scrollWidth > W + 1) {
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect()
      if (r.right > W + 1 && r.width > 0) {
        let p = el.parentElement, scroller = false
        while (p && p !== body) { const ox = getComputedStyle(p).overflowX; if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') { scroller = true; break } p = p.parentElement }
        if (!scroller) offenders.push((el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '')) + '@' + Math.round(r.right))
        if (offenders.length >= 5) break
      }
    }
  }
  const bg = getComputedStyle(body).backgroundColor
  const surface = getComputedStyle(de).getPropertyValue('--cw-surface').trim()
  const violet = []
  for (const el of Array.from(document.querySelectorAll('body, body *')).slice(0, 1500)) {
    const cs = getComputedStyle(el)
    for (const v of [cs.color, cs.backgroundColor, cs.borderTopColor]) {
      const m = v.match(/rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)(?:[ ,/]+([\\d.]+))?/)
      if (!m || (m[4] !== undefined && Number(m[4]) < 0.05)) continue
      const [r, g, b] = [m[1], m[2], m[3]].map(Number).map(x => x / 255)
      const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min
      if (!d) continue
      const s = d / (1 - Math.abs(2 * l - 1))
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
      h = (h * 60 + 360) % 360
      if (h >= 255 && h <= 335 && s >= 0.12 && l > 0.08 && l < 0.97) { violet.push(el.tagName.toLowerCase() + ' ' + v); break }
    }
    if (violet.length >= 5) break
  }
  const smallTargets = Array.from(document.querySelectorAll('button, a[href], [role="button"], input:not([type=hidden]), select'))
    .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.width < 44 || r.height < 44) })
    .slice(0, 5).map(el => el.tagName.toLowerCase() + ':' + (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 20))
  return {
    theme: de.getAttribute('data-theme'), scrollWidth: de.scrollWidth, innerWidth: W, layoutWidth: window.innerWidth,
    offenders, bg, surface, bodyClass: body ? body.className : '', violet, smallTargets,
    hasMain: !!document.querySelector('main, [role="main"]'), skipLink: !!document.querySelector('a[href^="#"]'),
    textLen: (body ? body.innerText : '').trim().length,
  }
})()`

function findChromium() {
  const explicit = opt('chromium', process.env.CHROME_PATH || process.env.CHROMIUM_PATH)
  if (explicit) return existsSync(explicit) ? explicit : null
  // Wrapper scripts can point at binaries that no longer exist, so probe each candidate.
  const works = p => spawnSync(p, ['--version'], { encoding: 'utf8', timeout: 10_000 }).status === 0
  const candidates = []
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome', 'brave']) {
    const r = spawnSync('sh', ['-c', `which -a ${name} 2>/dev/null`], { encoding: 'utf8' })
    if (r.status === 0) candidates.push(...r.stdout.split('\n').map(s => s.trim()).filter(Boolean))
  }
  candidates.push('/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  return [...new Set(candidates)].find(p => existsSync(p) && works(p)) ?? null
}

async function loadPlaywright() {
  for (const base of [join(ROOT, 'apps/web/'), ROOT + sep, HERE + sep]) {
    for (const mod of ['playwright', 'playwright-core', '@playwright/test']) {
      try {
        const resolved = createRequire(pathToFileURL(base).href).resolve(mod)
        const m = await import(pathToFileURL(resolved).href)
        const chromium = m.chromium ?? m.default?.chromium
        if (chromium) return chromium
      } catch { /* not installed here */ }
    }
  }
  return null
}

/** Playwright driver: same surface as the CDP driver below. */
async function playwrightDriver(chromium, exe) {
  const browser = await chromium.launch({ headless: true, ...(opt('chromium') && exe ? { executablePath: exe } : {}) })
  return {
    name: 'playwright',
    async visit(url, [width, height], theme, shotPath) {
      const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      const errors = []
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
      page.on('pageerror', e => errors.push(String(e)))
      await page.addInitScript(PREPAINT(theme))
      await page.goto(url, { waitUntil: 'load', timeout: 30_000 })
      await sleep(SETTLE_MS)
      const probe = await page.evaluate(PROBE(width))
      await page.screenshot({ path: shotPath, fullPage: false })
      await ctx.close()
      return { errors, probe }
    },
    close: () => browser.close(),
  }
}

/** Minimal Chrome DevTools Protocol driver using Node's global WebSocket. */
async function cdpDriver(exe) {
  if (typeof WebSocket === 'undefined') throw new Error('global WebSocket unavailable (need Node >= 22)')
  const profile = mkdtempSync(join(tmpdir(), 'cw-audit-'))
  const proc = spawn(exe, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] })
  const wsUrl = await new Promise((res, rej) => {
    let buf = ''
    const t = setTimeout(() => rej(new Error('Chromium did not expose DevTools within 20s')), 20_000)
    proc.stderr.on('data', d => {
      buf += d
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m) { clearTimeout(t); res(m[1]) }
    })
    proc.on('exit', code => { clearTimeout(t); rej(new Error(`Chromium exited (${code}): ${buf.slice(-300)}`)) })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP socket failed')) })
  let id = 0
  const pending = new Map(), listeners = new Set()
  ws.onmessage = ev => {
    const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString())
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id); pending.delete(msg.id)
      msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result)
    } else for (const l of listeners) l(msg)
  }
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const msgId = ++id
    pending.set(msgId, { res, rej })
    ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  const waitFor = (pred, ms) => new Promise((res, rej) => {
    const t = setTimeout(() => { listeners.delete(l); rej(new Error('timeout waiting for page load')) }, ms)
    const l = msg => { if (pred(msg)) { clearTimeout(t); listeners.delete(l); res(msg) } }
    listeners.add(l)
  })
  return {
    name: 'cdp',
    async visit(url, [width, height], theme, shotPath) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
      const { sessionId: sid } = await send('Target.attachToTarget', { targetId, flatten: true })
      const errors = []
      const onMsg = msg => {
        if (msg.sessionId !== sid) return
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')
          errors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '))
        if (msg.method === 'Runtime.exceptionThrown')
          errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text)
        if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error')
          errors.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ''}`.trim())
      }
      listeners.add(onMsg)
      try {
        await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable'].map(m => send(m, {}, sid)))
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }, sid)
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, sid)
        await send('Page.addScriptToEvaluateOnNewDocument', { source: PREPAINT(theme) }, sid)
        const loaded = waitFor(m => m.sessionId === sid && m.method === 'Page.loadEventFired', 30_000)
        const nav = await send('Page.navigate', { url }, sid)
        if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`)
        await loaded
        await sleep(SETTLE_MS)
        const ev = await send('Runtime.evaluate', { expression: PROBE(width), returnByValue: true }, sid)
        const shot = await send('Page.captureScreenshot', { format: 'png' }, sid)
        writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))
        return { errors, probe: ev.result.value }
      } finally {
        listeners.delete(onMsg)
        await send('Target.closeTarget', { targetId }).catch(() => {})
      }
    },
    async close() {
      try { ws.close() } catch {}
      proc.kill('SIGTERM')
      await sleep(200)
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.ttf': 'font/ttf' }
function serveDist() {
  return new Promise(res => {
    const server = createServer((req, reply) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
      let file = resolve(DIST, '.' + path)
      if (!file.startsWith(DIST)) { reply.writeHead(403); return reply.end() }
      if (!existsSync(file) || statSync(file).isDirectory()) file = existsSync(join(file, 'index.html')) ? join(file, 'index.html') : join(DIST, 'index.html')
      reply.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' })
      reply.end(readFileSync(file))
    })
    server.listen(0, '127.0.0.1', () => res({ server, url: `http://127.0.0.1:${server.address().port}/` }))
  })
}

async function browserChecks() {
  section = 'browser'
  if (flag('static-only')) return record('SKIP', 'browser run', '--static-only')
  let url = LIVE_URL, server = null
  if (!url) {
    if (!existsSync(join(DIST, 'index.html'))) return record(flag('require-browser') ? 'FAIL' : 'SKIP', 'app to load', 'no --url and no apps/web/dist build')
    ;({ server, url } = await serveDist())
  }
  const exe = findChromium()
  const pw = await loadPlaywright()
  let driver = null
  try {
    if (pw) driver = await playwrightDriver(pw, exe).catch(() => null)
    if (!driver && exe) driver = await cdpDriver(exe)
  } catch (e) {
    record(flag('require-browser') ? 'FAIL' : 'SKIP', 'browser launch', e.message)
  }
  if (!driver) {
    if (!rows.some(r => r.section === 'browser')) record(flag('require-browser') ? 'FAIL' : 'SKIP', 'browser available', 'install Playwright or Chromium (or pass --chromium)')
    server?.close()
    return
  }
  record('PASS', 'browser driver', `${driver.name} → ${url}`)
  mkdirSync(OUT, { recursive: true })
  try {
    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        section = `browser ${vp[0]}x${vp[1]} ${theme}`
        const shot = join(OUT, `cw-${vp[0]}x${vp[1]}-${theme}.png`)
        let res
        try { res = await driver.visit(url, vp, theme, shot) } catch (e) { record('FAIL', 'page loads', e.message); continue }
        const p = res.probe ?? {}
        check(res.errors.length === 0, 'zero console errors', preview(res.errors.map(e => e.slice(0, 140)), 2))
        check(p.scrollWidth <= vp[0] + 1 && p.layoutWidth <= vp[0] + 1, 'zero horizontal overflow', `scrollWidth ${p.scrollWidth} layout ${p.layoutWidth} vs ${vp[0]}${p.offenders?.length ? ' · ' + p.offenders.join(', ') : ''}`)
        check(p.theme === theme, 'html[data-theme] resolved', `got ${p.theme}`)
        check(p.textLen > 0, 'page renders content', `${p.textLen} chars`)
        check(!(p.violet?.length), 'no purple-family computed colours', preview(p.violet ?? []))
        warn(/\bcw-app\b/.test(p.bodyClass ?? ''), 'body.cw-app applied', p.bodyClass)
        const expectBg = theme === 'dark' ? 'rgb(23, 20, 17)' : 'rgb(255, 248, 242)'
        warn(p.bg === expectBg, 'body background is --cw-surface', `${p.bg} (expected ${expectBg})`)
        warn(p.hasMain, '<main> landmark present')
        warn(!(p.smallTargets?.length), 'targets ≥ 44×44px', preview(p.smallTargets ?? []))
        check(existsSync(shot), 'screenshot saved', rel(shot))
      }
    }
  } finally {
    await driver.close()
    server?.close()
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function table() {
  const color = process.stdout.isTTY && !process.env.NO_COLOR
  const paint = { PASS: 32, FAIL: 31, WARN: 33, SKIP: 90 }
  const ws = Math.max(7, ...rows.map(r => r.section.length)), wc = Math.min(60, Math.max(5, ...rows.map(r => r.check.length)))
  const line = '-'.repeat(ws + wc + 40)
  const out = [`${'#'.padStart(3)}  ${'Section'.padEnd(ws)}  ${'Check'.padEnd(wc)}  Result  Detail`, line]
  rows.forEach((r, i) => {
    const st = color ? `\x1b[${paint[r.status]}m${r.status.padEnd(6)}\x1b[0m` : r.status.padEnd(6)
    const d = r.detail.length > 90 ? r.detail.slice(0, 87) + '...' : r.detail
    out.push(`${String(i + 1).padStart(3)}  ${r.section.padEnd(ws)}  ${r.check.slice(0, wc).padEnd(wc)}  ${st}  ${d}`)
  })
  const counts = ['PASS', 'FAIL', 'WARN', 'SKIP'].map(s => `${s} ${rows.filter(r => r.status === s).length}`)
  return [...out, line, counts.join(' · ')].join('\n')
}

const t0 = Date.now()
console.log(`ChronoWeave visual audit · src=${rel(SRC)} dist=${existsSync(DIST) ? rel(DIST) : '(not built)'}${LIVE_URL ? ` url=${LIVE_URL}` : ''}`)
const srcFiles = walk(SRC)
const distFiles = walk(DIST)
scanPalette(srcFiles, 'src')
scanPalette(distFiles, 'dist')
scanBilling(srcFiles, 'src')
scanBilling(distFiles.filter(f => !/\.(css|svg)$/.test(f)), 'dist')
tokenContract()
cssGuardrails()
distChecks()
await browserChecks()

const failed = rows.filter(r => r.status === 'FAIL').length
console.log('\n' + table())
console.log(`\n${rows.length} checks in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${failed ? 'FAILED' : 'ALL PASS'}`)
const report = opt('json-report')
if (report) writeFileSync(report, JSON.stringify({ rows, failed }, null, 2))
process.exit(failed ? 1 : 0)
