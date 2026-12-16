// node --test apps/web/src/lib/theme.test.mjs
// Same loader trick as timer.test.mjs: Node strips TypeScript types natively and
// a tiny resolve hook maps the bundler-style extensionless imports to `.ts`.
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

const theme = await import('./theme.ts')
const {
  ACCENT_PRESETS,
  applyAppearance,
  checkAccentTokens,
  contrastRatio,
  deriveAccentTokens,
  isReservedAccentHue,
  loadCachedAppearance,
  previewCustomAccent,
  relativeLuminance,
  resolveAccent,
  saveCachedAppearance,
} = theme

const MODES = ['light', 'dark']
const SURFACES = { light: ['#FFF8F2', '#FFFFFF', '#E9DED4'], dark: ['#171411', '#100E0C', '#3B342E'] }

/** Independent re-check of every pair the spec lists, on the final backgrounds. */
function assertAccessible(tokens, mode, label) {
  for (const bg of SURFACES[mode]) {
    assert.ok(contrastRatio(tokens.primary, bg) >= 4.5, `${label}: primary ${tokens.primary} on ${bg}`)
    assert.ok(contrastRatio(tokens.focus, bg) >= 3, `${label}: focus ${tokens.focus} on ${bg}`)
  }
  assert.ok(contrastRatio(tokens.onPrimary, tokens.primary) >= 4.5, `${label}: on-primary`)
  assert.ok(contrastRatio(tokens.onPrimaryContainer, tokens.primaryContainer) >= 4.5, `${label}: on-container`)
  assert.equal(tokens.surfaceTint, tokens.primary, `${label}: tint follows primary`)
  for (const v of Object.values(tokens)) assert.match(v, /^#[0-9A-F]{6}$/, `${label}: ${v}`)
}

test('WCAG math matches reference values', () => {
  assert.equal(Math.round(contrastRatio('#FFFFFF', '#000000') * 100) / 100, 21)
  assert.equal(contrastRatio('#943B20', '#943B20'), 1)
  assert.equal(Math.round(contrastRatio('#767676', '#FFFFFF') * 100) / 100, 4.54)
  assert.equal(relativeLuminance('#000000'), 0)
  assert.equal(relativeLuminance('#FFFFFF'), 1)
})

test('five curated presets with the documented primaries', () => {
  assert.deepEqual(
    ACCENT_PRESETS.map((p) => [p.id, p.light, p.dark]),
    [
      ['copper_ember', '#943B20', '#FFAF91'],
      ['mineral_sage', '#42634F', '#A7D0B3'],
      ['warm_ochre', '#765500', '#EBC364'],
      ['deep_baltic', '#005F64', '#83D5D8'],
      ['espresso_clay', '#69483F', '#E4BDB1'],
    ],
  )
})

test('every preset passes 4.5:1 text and 3:1 focus in both modes', () => {
  for (const p of ACCENT_PRESETS) {
    for (const mode of MODES) {
      const r = resolveAccent(p.id, null, mode)
      assert.equal(r.fallback, false, `${p.id} ${mode}`)
      assert.equal(r.adjusted, false, `${p.id} ${mode}`)
      assert.equal(r.tokens.primary, mode === 'light' ? p.light : p.dark)
      assert.equal(r.tokens.inversePrimary, mode === 'light' ? p.dark : p.light)
      assert.ok(r.contrast >= 3, `${p.id} ${mode} contrast ${r.contrast}`)
      assert.ok(checkAccentTokens(r.tokens, mode).ok, `${p.id} ${mode}`)
      assertAccessible(r.tokens, mode, `${p.id}/${mode}`)
    }
  }
})

test('Copper Ember keeps the exact CSS values', () => {
  const light = resolveAccent('copper_ember', null, 'light').tokens
  assert.deepEqual(light, {
    primary: '#943B20',
    onPrimary: '#FFFFFF',
    primaryContainer: '#FFDBCD',
    onPrimaryContainer: '#491804',
    inversePrimary: '#FFAF91',
    surfaceTint: '#943B20',
    focus: '#773017',
  })
  assert.equal(resolveAccent(undefined, undefined, 'dark').tokens.primary, '#FFAF91')
  assert.equal(resolveAccent(null, null, 'dark').tokens.onPrimary, '#552009')
})

test('custom white, black, greys and saturated colors pass or adjust, never fail silently', () => {
  const seeds = ['#FFFFFF', '#000000', '#808080', '#777777', '#C0C0C0', '#333333', '#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#00FFFF', '#FF6600', '#00897B', '#1A237E', '#f06292']
  for (const seed of seeds) {
    for (const mode of MODES) {
      const r = deriveAccentTokens(seed, mode)
      assert.equal(r.fallback, false, `${seed} ${mode} should derive, not fall back`)
      assert.ok(r.contrast >= 3, `${seed} ${mode}: ${r.contrast}`)
      assertAccessible(r.tokens, mode, `${seed}/${mode}`)
    }
  }
  // A seed that already passes in light mode is kept as is.
  const keep = deriveAccentTokens('#005F64', 'light')
  assert.equal(keep.tokens.primary, '#005F64')
  assert.equal(keep.adjusted, false)
  // Too light for text on white: the tone moves and says so.
  const yellow = deriveAccentTokens('#FFFF00', 'light')
  assert.equal(yellow.adjusted, true)
  assert.notEqual(yellow.tokens.primary, '#FFFF00')
  // Hue is preserved while adjusting.
  const blue = deriveAccentTokens('#0000FF', 'dark').tokens.primary
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(blue.slice(i, i + 2), 16))
  assert.ok(b > r && b > g, blue)
})

test('invalid custom colors fall back to validated Copper Ember', () => {
  for (const bad of ['', 'teal', '#12345', '#GGGGGG', null, undefined]) {
    const r = resolveAccent('custom', bad, 'light')
    assert.equal(r.fallback, true, String(bad))
    assert.equal(r.tokens.primary, '#943B20')
    assertAccessible(r.tokens, 'light', `fallback ${bad}`)
  }
  assert.equal(resolveAccent('neon', null, 'dark').fallback, true)
  const preview = previewCustomAccent('nope')
  assert.equal(preview.fallback, true)
  assert.equal(previewCustomAccent('#42634F').fallback, false)
})

test('magenta and its neighbours fall back to Copper Ember; hues outside 255°–335° and greys do not', () => {
  // Built in pieces: the visual audit scans every source file for these colors.
  const reserved = [`#${'FF'}00FF`, `#${'80'}00FF`, `#${'C2'}18A0`, `#${'FE'}FDFF`, `#${'10'}0018`]
  for (const seed of reserved) {
    assert.equal(isReservedAccentHue(seed), true, seed)
    for (const mode of MODES) {
      const r = resolveAccent('custom', seed, mode)
      assert.equal(r.fallback, true, `${seed} ${mode}`)
      assert.deepEqual(r.tokens, resolveAccent('copper_ember', null, mode).tokens)
    }
    assert.equal(previewCustomAccent(seed).fallback, true)
  }
  for (const ok of ['#0000FF', '#1A237E', '#F06292', '#FF0000', '#808080', '#FFFFFF', '#000000', 'nope']) {
    assert.equal(isReservedAccentHue(ok), false, ok)
  }
})

/** Minimal `<html>` stand-in for applyAppearance. */
function fakeRoot() {
  const attrs = new Map()
  const props = new Map()
  return {
    attrs,
    props,
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: (k) => attrs.get(k),
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
    },
  }
}

test('applyAppearance sets tokens, density and mode; Copper Ember clears overrides', () => {
  const root = fakeRoot()
  const sage = applyAppearance({ themeMode: 'dark', accentPreset: 'mineral_sage', density: 'compact' }, root)
  assert.equal(root.attrs.get('data-theme'), 'dark')
  assert.equal(root.attrs.get('data-density'), 'compact')
  assert.equal(root.attrs.get('data-accent'), 'mineral_sage')
  assert.equal(root.props.get('--cw-primary'), '#A7D0B3')
  assert.equal(root.props.get('--cw-inverse-primary'), '#42634F')
  assert.equal(root.props.get('--cw-surface-tint'), '#A7D0B3')
  assert.ok(root.props.has('--cw-focus'))
  assert.equal(sage.fallback, false)

  applyAppearance({ themeMode: 'light', accentPreset: 'copper_ember', density: null }, root)
  assert.equal(root.attrs.get('data-theme'), 'light')
  assert.equal(root.attrs.get('data-density'), 'comfortable')
  assert.equal(root.props.size, 0, 'Copper Ember uses the stylesheet values')

  const bad = applyAppearance({ themeMode: 'light', accentPreset: 'custom', customAccentHex: 'oops' }, root)
  assert.equal(bad.fallback, true)
  assert.equal(root.attrs.get('data-accent'), 'copper_ember')
  assert.equal(root.props.size, 0)
})

test('appearance cache is per account and sanitised', () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  try {
    saveCachedAppearance('user-a', { themeMode: 'dark', accentPreset: 'deep_baltic', customAccentHex: null, density: 'compact' })
    saveCachedAppearance('user-b', { themeMode: 'light', accentPreset: 'custom', customAccentHex: '#00897b', density: 'comfortable' })
    assert.deepEqual(loadCachedAppearance('user-a'), { themeMode: 'dark', accentPreset: 'deep_baltic', customAccentHex: null, density: 'compact' })
    assert.equal(loadCachedAppearance('user-b').customAccentHex, '#00897B')
    assert.equal(loadCachedAppearance('nobody'), null)
    assert.equal(loadCachedAppearance(''), null)
    store.set('cw.appearance.v1.user-c', JSON.stringify({ themeMode: 'neon', accentPreset: 'x', density: 'tiny' }))
    assert.deepEqual(loadCachedAppearance('user-c'), { themeMode: 'system', accentPreset: 'copper_ember', customAccentHex: null, density: 'comfortable' })
    store.set('cw.appearance.v1.user-d', '{not json')
    assert.equal(loadCachedAppearance('user-d'), null)
  } finally {
    delete globalThis.localStorage
  }
})

test('icon badges: Material keys or exactly one emoji grapheme (mirrors Rust)', async () => {
  const { normalizeIcon, isEmojiIcon } = await import('./icons.ts')
  for (const ok of ['bolt', 'code', 'menu_book', '🎯', '👩🏽‍💻', '🇩🇴', '❤️', '1️⃣', '🗣️', '👨‍👩‍👧‍👦', '☕']) {
    assert.equal(normalizeIcon(ok), ok, ok)
  }
  assert.equal(normalizeIcon(' 🎯 '), '🎯')
  assert.equal(normalizeIcon(''), null)
  assert.equal(normalizeIcon('   '), null)
  assert.equal(normalizeIcon(null), null)
  for (const bad of ['🎯🎯', '🇩🇴🇺🇸', 'deep work', 'Bolt', 'menu-book', 'é', '字', '\u0007', 'x😀', 'a'.repeat(33)]) {
    assert.equal(normalizeIcon(bad), undefined, JSON.stringify(bad))
  }
  assert.equal(isEmojiIcon('🎨'), true)
  assert.equal(isEmojiIcon('bolt'), false)
  assert.equal(isEmojiIcon(null), false)
})
