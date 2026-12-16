// node --test apps/web/src/components/ConfirmDialog.test.mjs
// Bundled in memory with Vite's esbuild (see CwSelect.test.mjs) so the TSX module and
// react-dom/server share one React instance.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const out = await build({
  stdin: {
    contents: `
      export * from './ConfirmDialog.tsx'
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

/** Settle every queued request so tests stay independent. */
function drain() {
  for (let r = M.currentDialog(); r; r = M.currentDialog()) M.dismissDialog(r.id)
}

test('confirmDialog resolves true on confirm and false on dismissal', async () => {
  drain()
  const yes = M.confirmDialog({ title: '¿Eliminar?', confirmLabel: 'Eliminar' })
  M.settleDialog(M.currentDialog().id, true)
  assert.equal(await yes, true)

  const no = M.confirmDialog({ title: '¿Eliminar?', confirmLabel: 'Eliminar', destructive: true })
  M.dismissDialog(M.currentDialog().id)
  assert.equal(await no, false)
})

test('promptDialog: cancel is null, an empty confirmation is an empty string', async () => {
  drain()
  const cancelled = M.promptDialog({ title: 'Renombrar', label: 'Nombre', confirmLabel: 'Guardar' })
  M.dismissDialog(M.currentDialog().id)
  assert.equal(await cancelled, null)

  const empty = M.promptDialog({ title: 'Renombrar', label: 'Nombre', confirmLabel: 'Guardar' })
  M.settleDialog(M.currentDialog().id, '')
  assert.equal(await empty, '')
})

test('alertDialog resolves undefined once dismissed', async () => {
  drain()
  const p = M.alertDialog({ title: 'No se pudo guardar' })
  M.dismissDialog(M.currentDialog().id)
  assert.equal(await p, undefined)
})

test('requests queue in order and each resolves exactly once', async () => {
  drain()
  const seen = []
  const a = M.confirmDialog({ title: 'A', confirmLabel: 'Sí' }).then((v) => seen.push(['A', v]))
  const b = M.promptDialog({ title: 'B', label: 'x', confirmLabel: 'OK' }).then((v) => seen.push(['B', v]))
  assert.equal(M.pendingDialogs(), 2)
  const first = M.currentDialog()
  assert.equal(first.options.title, 'A')
  assert.equal(M.settleDialog(first.id, true), true)
  assert.equal(M.settleDialog(first.id, false), false, 'second resolution ignored')
  assert.equal(M.dismissDialog(first.id), false)
  assert.equal(M.currentDialog().options.title, 'B')
  M.settleDialog(M.currentDialog().id, 'hola')
  await Promise.all([a, b])
  assert.deepEqual(seen, [
    ['A', true],
    ['B', 'hola'],
  ])
  assert.equal(M.currentDialog(), null)
})

test('subscribers hear every queue change', () => {
  drain()
  let calls = 0
  const off = M.subscribeDialogs(() => calls++)
  void M.confirmDialog({ title: 'x', confirmLabel: 'y' })
  M.dismissDialog(M.currentDialog().id)
  off()
  void M.confirmDialog({ title: 'x', confirmLabel: 'y' })
  drain()
  assert.equal(calls, 2)
})

test('cancelValue per kind', () => {
  assert.equal(M.cancelValue('confirm'), false)
  assert.equal(M.cancelValue('prompt'), null)
  assert.equal(M.cancelValue('alert'), undefined)
})

test('host renders a closed sheet when idle', () => {
  drain()
  const m = M.renderToStaticMarkup(M.createElement(M.ConfirmDialogHost))
  assert.match(m, /^<dialog class="cw-sheet cw-confirm"/)
  assert.doesNotMatch(m, /cw-confirm__body/)
})

test('web sources contain no native confirm/alert/prompt and no native select/datalist', () => {
  const src = join(here, '..')
  const offenders = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(tsx?|jsx?)$/.test(name) && !/\.test\./.test(name)) {
        const text = readFileSync(p, 'utf8')
        if (/\bwindow\.(confirm|alert|prompt)\s*\(|(^|[^.\w])(alert|prompt)\s*\(/m.test(text)) offenders.push(`${p}: native dialog`)
        if (/<(select|datalist)\b/.test(text)) offenders.push(`${p}: native select/datalist`)
      }
    }
  }
  walk(src)
  assert.deepEqual(offenders, [])
})

test('dialogBadge: red only for irreversible removal and failures', () => {
  assert.deepEqual(M.dialogBadge('confirm', { destructive: true }), { icon: 'delete_forever', tone: 'error' })
  assert.deepEqual(M.dialogBadge('confirm', {}), { icon: 'help', tone: 'primary' })
  assert.deepEqual(M.dialogBadge('prompt', {}), { icon: 'edit', tone: 'primary' })
  assert.deepEqual(M.dialogBadge('alert', { tone: 'error' }), { icon: 'error', tone: 'error' })
  assert.deepEqual(M.dialogBadge('alert', {}), { icon: 'info', tone: 'secondary' })
})
