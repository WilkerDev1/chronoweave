// node --test apps/web/src/components/CwSelect.test.mjs
// TSX cannot be type-stripped by Node, so the components are bundled in memory with the
// esbuild that ships with Vite (CSS imports become empty modules) and imported from a
// data: URL together with react-dom/server for markup checks.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: `
      export * from './CwSelect.tsx'
      export { comboSuggestions, CwCombobox } from './CwCombobox.tsx'
      export { createElement } from 'react'
      export { renderToStaticMarkup } from 'react-dom/server.browser'
    `,
    resolveDir: here,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'silent',
})
const M = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`)
const h = M.createElement
const html = (props) => M.renderToStaticMarkup(h(M.CwSelect, { onChange: () => {}, ...props }))

const opts = [
  { value: '', label: 'Sin cliente' },
  { value: 'a', label: 'Árbol' },
  { value: 'b', label: 'Barco', disabled: true },
  { value: 'c', label: 'Casa', subtitle: 'Europa/Madrid' },
  { value: 'd', label: 'Diseño gráfico' },
]

test('normalizeText ignores case, accents and spacing', () => {
  assert.equal(M.normalizeText('  Diseño   Gráfico '), 'diseno grafico')
  assert.equal(M.normalizeText('ÁRBOL'), 'arbol')
})

test('stepEnabled / firstEnabled / lastEnabled skip disabled options without wrapping', () => {
  assert.equal(M.stepEnabled(opts, 1, 1), 3)
  assert.equal(M.stepEnabled(opts, 3, -1), 1)
  assert.equal(M.stepEnabled(opts, 4, 1), 4, 'stays on the last')
  assert.equal(M.stepEnabled(opts, 0, -1), 0, 'stays on the first')
  assert.equal(M.firstEnabled([{ disabled: true }, {}]), 1)
  assert.equal(M.lastEnabled([{}, { disabled: true }]), 0)
  assert.equal(M.firstEnabled([{ disabled: true }]), -1)
})

test('typeaheadIndex: accent-insensitive prefix, skips disabled, cycles on repeated letter', () => {
  assert.equal(M.typeaheadIndex(opts, 'a', -1), 1, '«a» finds «Árbol»')
  assert.equal(M.typeaheadIndex(opts, 'arb', 0), 1)
  assert.equal(M.typeaheadIndex(opts, 'b', 0), -1, 'disabled «Barco» is never reached')
  assert.equal(M.typeaheadIndex(opts, 'dise', 0), 4)
  const many = [{ label: 'Lunes' }, { label: 'Martes' }, { label: 'Miércoles' }, { label: 'Jueves' }]
  assert.equal(M.typeaheadIndex(many, 'm', 1), 2, 'single letter starts after the active option')
  assert.equal(M.typeaheadIndex(many, 'mm', 2), 1, 'repeated letter cycles and wraps')
  assert.equal(M.typeaheadIndex(many, 'mi', 2), 2, 'longer query refines in place')
  assert.equal(M.typeaheadIndex(many, 'x', 0), -1)
})

test('filterOptions matches label and subtitle words; resultsMessage pluralises', () => {
  assert.deepEqual(M.filterOptions(opts, 'madrid').map((o) => o.value), ['c'])
  assert.deepEqual(M.filterOptions(opts, 'grafico dis').map((o) => o.value), ['d'])
  assert.equal(M.filterOptions(opts, '  ').length, opts.length)
  assert.equal(M.resultsMessage(0), 'Sin resultados')
  assert.equal(M.resultsMessage(1), '1 resultado')
  assert.equal(M.resultsMessage(12), '12 resultados')
})

test('indexOfValue keeps empty string, zero and special ids distinct', () => {
  const v = [{ value: '' }, { value: 0 }, { value: '0' }, { value: '__none__' }]
  assert.equal(M.indexOfValue(v, ''), 0)
  assert.equal(M.indexOfValue(v, 0), 1)
  assert.equal(M.indexOfValue(v, '0'), 2)
  assert.equal(M.indexOfValue(v, '__none__'), 3)
  assert.equal(M.indexOfValue(v, 'x'), -1)
})

test('placeMenu: below with a 4px gap, flips above, keeps 8px margins, min width = trigger', () => {
  const below = M.placeMenu({ top: 100, bottom: 148, left: 20, width: 200 }, 150, 200, 1024, 768)
  assert.equal(below.side, 'below')
  assert.equal(below.top, 152)
  assert.equal(below.left, 20)
  assert.equal(below.minWidth, 200)

  const above = M.placeMenu({ top: 600, bottom: 648, left: 20, width: 200 }, 200, 300, 1024, 768)
  assert.equal(above.side, 'above')
  assert.equal(above.top, 600 - 4 - 300)
  assert.ok(above.maxHeight <= 600 - 4 - 8)

  const edge = M.placeMenu({ top: 100, bottom: 148, left: 900, width: 200 }, 300, 100, 1024, 768)
  assert.equal(edge.left, 1024 - 8 - 300, 'pulled inside the right margin')

  const narrow = M.placeMenu({ top: 100, bottom: 148, left: 0, width: 500 }, 100, 100, 320, 640)
  assert.equal(narrow.minWidth, 320 - 16, 'min width limited to the available space')
  assert.equal(narrow.left, 8)

  const cramped = M.placeMenu({ top: 300, bottom: 348, left: 10, width: 100 }, 100, 1000, 1024, 700)
  assert.ok(cramped.maxHeight <= 320)
})

test('trigger markup: button, label + value naming, popup semantics and hidden field', () => {
  const m = html({ id: 'client', label: 'Cliente', value: '', options: opts, name: 'client_id' })
  assert.match(m, /<button type="button" id="client"/)
  assert.match(m, /aria-haspopup="listbox"/)
  assert.match(m, /aria-expanded="false"/)
  assert.doesNotMatch(m, /aria-controls=/, 'only while open')
  assert.match(m, /aria-labelledby="client-label client-value"/)
  assert.match(m, /<span id="client-label" class="field-label">Cliente<\/span>/)
  assert.match(m, /<span id="client-value" class="cw-select__value">Sin cliente<\/span>/)
  assert.match(m, /<input type="hidden" name="client_id" value=""\/>/)
  assert.doesNotMatch(m, /<(select|option)\b/)
})

test('trigger markup: zero value, placeholder, hidden label and disabled state', () => {
  const zero = html({ id: 'wk', label: 'Inicio', value: 0, options: [{ value: 0, label: 'Domingo' }, { value: 1, label: 'Lunes' }], hideLabel: true })
  assert.match(zero, /class="sr-only">Inicio</)
  assert.match(zero, />Domingo</)
  const missing = html({ id: 'p', label: 'Proyecto', value: 'zzz', options: opts, placeholder: 'Elige…', disabled: true, name: 'p' })
  assert.match(missing, /data-placeholder="true"/)
  assert.match(missing, />Elige…</)
  assert.match(missing, /disabled=""/)
  assert.match(missing, /<input type="hidden" name="p" disabled="" value="zzz"\/>/)
})

test('comboSuggestions: accent-insensitive contains, dedupe, hides the exact text', () => {
  const s = ['Diseño web', 'diseno web', 'Reunión', 'Diseño gráfico']
  assert.deepEqual(M.comboSuggestions(s, ''), ['Diseño web', 'Reunión', 'Diseño gráfico'])
  assert.deepEqual(M.comboSuggestions(s, 'dise'), ['Diseño web', 'Diseño gráfico'])
  assert.deepEqual(M.comboSuggestions(s, 'diseño web'), [], 'exact match needs no suggestion')
  assert.equal(M.comboSuggestions(['a', 'ab', 'abc'], 'a', 1).length, 1)
})

test('combobox markup keeps a free-text field with combobox semantics', () => {
  const m = M.renderToStaticMarkup(h(M.CwCombobox, { id: 'desc', value: 'Rev', onChange: () => {}, suggestions: ['Revisión'], placeholder: '¿Qué?' }))
  assert.match(m, /^<input id="desc" class="input"/)
  assert.match(m, /value="Rev"/)
  assert.match(m, /autoComplete="off"/)
  assert.match(m, /role="combobox"/)
  assert.match(m, /aria-autocomplete="list"/)
  assert.match(m, /aria-expanded="false"/)
  assert.doesNotMatch(m, /<(datalist)\b| list=/)
})
