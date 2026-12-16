// node --test apps/web/src/features/deck/mentions.test.mjs
// Node ≥ 23.6 strips TypeScript types natively; the hook maps extensionless imports to .ts.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        return next(`${specifier}.ts`, context)
      } catch {
        /* fall through */
      }
    }
    return next(specifier, context)
  },
})

const M = await import('./mentions.ts')

const at = (text, phrases) => M.findMentionToken(text, text.length, phrases)

test('normalize: case, accents and spacing are ignored', () => {
  assert.equal(M.normalize('  Diseño   Gráfico '), 'diseno grafico')
  assert.equal(M.normalize('ÁRBOL'), 'arbol')
  assert.equal(M.normalize('Pingüino'), 'pinguino')
})

test('findMentionToken: @ and # at start or after whitespace', () => {
  assert.deepEqual(at('@cli'), { trigger: '@', query: 'cli', start: 0, end: 4 })
  assert.deepEqual(at('Revisar #urg'), { trigger: '#', query: 'urg', start: 8, end: 12 })
  assert.deepEqual(at('Revisar @'), { trigger: '@', query: '', start: 8, end: 9 })
  assert.deepEqual(at('a\t#x'), { trigger: '#', query: 'x', start: 2, end: 4 })
})

test('findMentionToken: e-mails, glued triggers and literal "@ " never open the list', () => {
  assert.equal(at('escribir a ana@b.com'), null)
  assert.equal(at('C#'), null)
  assert.equal(at('precio 5#'), null)
  assert.equal(at('hola @ '), null)
  assert.equal(at('sin trigger'), null)
  assert.equal(M.findMentionToken('', 0), null)
})

test('findMentionToken: the caret bounds the token', () => {
  const text = 'Leer @doc y más'
  assert.deepEqual(M.findMentionToken(text, 9), { trigger: '@', query: 'doc', start: 5, end: 9 })
  assert.equal(M.findMentionToken(text, 3), null)
})

test('findMentionToken: # stops at whitespace; @ keeps spaces only while a project matches', () => {
  assert.equal(at('#mi etiqueta'), null)
  const phrases = ['Mi proyecto', 'Otro']
  assert.deepEqual(at('Leer @mi proy', phrases), { trigger: '@', query: 'mi proy', start: 5, end: 13 })
  assert.equal(at('Leer @mi casa', phrases), null)
  assert.equal(at('Leer @mi  proy', phrases), null)
  assert.equal(at('@mi proy'), null) // no catalog phrases: spaces close the token
})

test('findMentionToken: newlines and very long queries end the token', () => {
  assert.equal(at('@foo\nbar'), null)
  assert.equal(at('@' + 'x'.repeat(M.MAX_QUERY + 1)), null)
  assert.ok(at('@' + 'x'.repeat(M.MAX_QUERY)))
})

test('matchRank: exact < prefix < word prefix < substring', () => {
  assert.equal(M.matchRank('Diseño', 'diseno'), 0)
  assert.equal(M.matchRank('Diseño web', 'dis'), 1)
  assert.equal(M.matchRank('App móvil', 'mov'), 2)
  assert.equal(M.matchRank('Backend', 'ken'), 3)
  assert.equal(M.matchRank('Backend', 'zzz'), -1)
  assert.equal(M.matchRank('Backend', ''), 3)
})

const items = [
  { id: 'p1', name: 'Diseño web' },
  { id: 'p2', name: 'Desarrollo' },
  { id: 'p3', name: 'Documentación' },
  { id: 'p4', name: 'Archivado', archived: true },
  { id: 'p5', name: 'Deporte' },
  { id: 'p6', name: 'Dentista' },
  { id: 'p7', name: 'Diario' },
]

test('filterMentions: accent/case-insensitive, archived hidden, best match first, recents break ties', () => {
  assert.deepEqual(
    M.filterMentions(items, 'DISE').map((i) => i.id),
    ['p1'],
  )
  assert.deepEqual(
    M.filterMentions(items, 'arch').map((i) => i.id),
    [],
  )
  // Same rank (prefix "d"): recents first, then alphabetical.
  assert.deepEqual(
    M.filterMentions(items, 'd', ['p7', 'p3']).map((i) => i.id),
    ['p7', 'p3', 'p6', 'p5', 'p2'],
  )
})

test('filterMentions: empty query lists recents first and caps at five rows', () => {
  const out = M.filterMentions(items, '', ['p5'])
  assert.equal(out.length, M.MAX_ROWS)
  assert.equal(out[0].id, 'p5')
  assert.ok(!out.some((i) => i.archived))
})

test('canCreate / creatableName: new valid names only', () => {
  assert.equal(M.canCreate('Nuevo cliente', items), true)
  assert.equal(M.canCreate('diseno WEB', items), false) // exact twin, accents/case ignored
  assert.equal(M.canCreate('   ', items), false)
  assert.equal(M.canCreate('!!!', items), false)
  assert.equal(M.canCreate('x'.repeat(M.MAX_NAME + 1), items), false)
  assert.equal(M.creatableName('  Mi   tarea  '), 'Mi tarea')
})

test('removeToken: removes only the token and returns the caret', () => {
  assert.deepEqual(M.removeToken('foo @bar baz', { start: 4, end: 8 }), { text: 'foo baz', caret: 4 })
  assert.deepEqual(M.removeToken('foo @bar', { start: 4, end: 8 }), { text: 'foo ', caret: 4 })
  assert.deepEqual(M.removeToken('@bar baz', { start: 0, end: 4 }), { text: 'baz', caret: 0 })
  assert.deepEqual(M.removeToken('#x', { start: 0, end: 2 }), { text: '', caret: 0 })
  // Text outside the token is untouched, including other mentions typed literally.
  assert.deepEqual(M.removeToken('a @b c@d', { start: 2, end: 4 }), { text: 'a c@d', caret: 2 })
})

test('insertTrigger: adds a separating space when needed', () => {
  assert.deepEqual(M.insertTrigger('', 0, '@'), { text: '@', caret: 1 })
  assert.deepEqual(M.insertTrigger('Leer', 4, '#'), { text: 'Leer #', caret: 6 })
  assert.deepEqual(M.insertTrigger('Leer ', 5, '@'), { text: 'Leer @', caret: 6 })
  assert.deepEqual(M.insertTrigger('ab', 99, '@'), { text: 'ab @', caret: 4 })
})

test('toggleId / uniqueIds keep order and uniqueness', () => {
  assert.deepEqual(M.toggleId(['a', 'b'], 'c'), ['a', 'b', 'c'])
  assert.deepEqual(M.toggleId(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(M.uniqueIds(['a', 'b', 'a', 'c', 'b']), ['a', 'b', 'c'])
})

test('recentUse: newest entries first, unique ids', () => {
  const r = M.recentUse([
    { start_time: '2026-12-01T10:00:00Z', project_id: 'p1', tag_ids: ['t1'] },
    { start_time: '2026-12-03T10:00:00Z', project_id: 'p2', tag_ids: ['t2', 't1'] },
    { start_time: '2026-12-02T10:00:00Z', project_id: 'p1', tag_ids: [] },
    { start_time: '2026-12-04T10:00:00Z', project_id: null, tag_ids: ['t3'] },
  ])
  assert.deepEqual(r.projects, ['p2', 'p1'])
  assert.deepEqual(r.tags, ['t3', 't2', 't1'])
})

test('removeLatestToken: typing while a project is being created is never overwritten', () => {
  const token = at('Revisar @web')
  // Nothing typed: same result as removeToken.
  assert.deepEqual(M.removeLatestToken('Revisar @web', token, 12), { text: 'Revisar ', caret: 8 })
  // Typed after the token: kept, and the caret stays at the end of the new text.
  assert.deepEqual(M.removeLatestToken('Revisar @web portada nueva', token, 26), { text: 'Revisar portada nueva', caret: 21 })
  // Typed before it: the token is found at its new position; a caret before it does not move.
  assert.deepEqual(M.removeLatestToken('Hoy Revisar @web', token, 3), { text: 'Hoy Revisar ', caret: 3 })
  // Edited, continued or deleted: nothing to replace.
  assert.equal(M.removeLatestToken('Revisar @website', token, 16), null)
  assert.equal(M.removeLatestToken('Revisar ', token, 8), null)
  assert.equal(M.removeLatestToken('ana@web', token, 7), null)
  // Two equal tokens: the one closest to where it was typed goes.
  assert.deepEqual(M.removeLatestToken('@web Revisar @web', token, 17), { text: '@web Revisar ', caret: 13 })
})

test('mentionAllowedWhileComposing: Android Latin words yes; CJK and dead-key accents no', () => {
  assert.equal(M.mentionAllowedWhileComposing(''), true)
  assert.equal(M.mentionAllowedWhileComposing(undefined), true)
  assert.equal(M.mentionAllowedWhileComposing('trabajo'), true)
  assert.equal(M.mentionAllowedWhileComposing('Diseño'), true)
  assert.equal(M.mentionAllowedWhileComposing('café 2'), true)
  assert.equal(M.mentionAllowedWhileComposing('´'), false)
  assert.equal(M.mentionAllowedWhileComposing('¨'), false)
  assert.equal(M.mentionAllowedWhileComposing('é'), false)
  assert.equal(M.mentionAllowedWhileComposing('にほん'), false)
  assert.equal(M.mentionAllowedWhileComposing('中文'), false)
  assert.equal(M.mentionAllowedWhileComposing('한국'), false)
  // Composing a word after an explicit trigger still finds the token.
  assert.deepEqual(M.findMentionToken('Leer @pro', 9), { trigger: '@', query: 'pro', start: 5, end: 9 })
})
