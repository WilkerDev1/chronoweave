// node --test apps/web/src/lib/supabaseAuth.test.mjs
// Node ≥ 23.6 strips TypeScript types natively; supabaseAuth.ts has no runtime imports.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
}

const S = await import('./supabaseAuth.ts')
const cfg = { url: 'https://abc.supabase.co/', anon_key: 'anon-key' }

/** Records requests and answers with the given status/body. */
function fakeFetch(status, body) {
  const calls = []
  const f = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined })
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }
  return { f, calls }
}

test('generatePkce: 43-char base64url verifier and its S256 challenge', async () => {
  const { verifier, challenge } = await S.generatePkce()
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/)
  const expected = createHash('sha256').update(verifier).digest('base64url')
  assert.equal(challenge, expected)
  const again = await S.generatePkce()
  assert.notEqual(again.verifier, verifier)
})

test('base64url has no padding or +/', () => {
  assert.equal(S.base64url(new Uint8Array([251, 255, 191])), '-_-_')
  assert.equal(S.base64url(new Uint8Array([1])), 'AQ')
})

test('pending sign-in: saved, taken once, expires after 10 minutes', () => {
  const v = 'v'.repeat(43)
  S.savePending({ verifier: v, serverUrl: 'https://srv', supabase: cfg }, 1_000)
  assert.equal(S.hasPending(1_000 + 60_000), true)
  const p = S.takePending(1_000 + 60_000)
  assert.equal(p.verifier, v)
  assert.equal(p.serverUrl, 'https://srv')
  assert.equal(S.takePending(1_000 + 60_000), null, 'a verifier is used once')

  S.savePending({ verifier: v, serverUrl: '', supabase: cfg }, 1_000)
  assert.equal(S.takePending(1_000 + S.PENDING_TTL_MS + 1), null)
  assert.equal(mem.has(S.PENDING_KEY), false, 'expired state is cleared')

  mem.set(S.PENDING_KEY, '{not json')
  assert.equal(S.hasPending(), false)
  assert.equal(mem.has(S.PENDING_KEY), false)
})

test('buildGoogleAuthorizeUrl', () => {
  const url = S.buildGoogleAuthorizeUrl(cfg, 'chronoweave://auth/callback', 'abc_-')
  assert.equal(
    url,
    'https://abc.supabase.co/auth/v1/authorize?provider=google&redirect_to=chronoweave%3A%2F%2Fauth%2Fcallback&code_challenge=abc_-&code_challenge_method=S256&prompt=select_account',
  )
})

test('exchangePkceCode posts auth_code + code_verifier with the anon key', async () => {
  const { f, calls } = fakeFetch(200, { access_token: 'sb-at', user: { id: 'u1' } })
  const r = await S.exchangePkceCode(cfg, 'the-code', 'the-verifier', f)
  assert.deepEqual(r, { access_token: 'sb-at', user: { id: 'u1' } })
  assert.equal(calls[0].url, 'https://abc.supabase.co/auth/v1/token?grant_type=pkce')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.apikey, 'anon-key')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
  assert.deepEqual(calls[0].body, { auth_code: 'the-code', code_verifier: 'the-verifier' })
})

test('exchangePkceCode: an invalid flow state reads as an expired link', async () => {
  const { f } = fakeFetch(404, { code: 404, error_code: 'flow_state_not_found', msg: 'invalid flow state, no valid flow state found' })
  await assert.rejects(S.exchangePkceCode(cfg, 'c', 'v', f), (e) => S.isSupabaseAuthError(e) && e.message === S.MSG.linkExpired)
})

test('signInWithPassword: token on success, Spanish invalid-credentials error on 400', async () => {
  const ok = fakeFetch(200, { access_token: 'tok', refresh_token: 'r' })
  assert.deepEqual(await S.signInWithPassword(cfg, 'a@b.co', 'pw', ok.f), { access_token: 'tok' })
  assert.equal(ok.calls[0].url, 'https://abc.supabase.co/auth/v1/token?grant_type=password')
  assert.deepEqual(ok.calls[0].body, { email: 'a@b.co', password: 'pw' })

  const bad = fakeFetch(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' })
  await assert.rejects(S.signInWithPassword(cfg, 'a@b.co', 'x', bad.f), (e) => e.status === 400 && e.message === S.MSG.invalidCredentials)

  const unconfirmed = fakeFetch(400, { error_code: 'email_not_confirmed', msg: 'Email not confirmed' })
  await assert.rejects(S.signInWithPassword(cfg, 'a@b.co', 'x', unconfirmed.f), (e) => e.message === S.MSG.emailNotConfirmed)

  const offline = async () => {
    throw new TypeError('Failed to fetch')
  }
  await assert.rejects(S.signInWithPassword(cfg, 'a@b.co', 'x', offline), (e) => e.status === 0 && e.message === S.MSG.network)
})

test('signUpWithEmail: immediate session or confirmation pending', async () => {
  const instant = fakeFetch(200, { access_token: 'new-at', user: { id: 'u' } })
  assert.deepEqual(await S.signUpWithEmail(cfg, 'a@b.co', 'password1', 'Ana', 'https://chrono.example/', instant.f), {
    access_token: 'new-at',
    needsConfirmation: false,
  })
  assert.equal(instant.calls[0].url, 'https://abc.supabase.co/auth/v1/signup?redirect_to=https%3A%2F%2Fchrono.example%2F')
  assert.deepEqual(instant.calls[0].body, { email: 'a@b.co', password: 'password1', data: { full_name: 'Ana', name: 'Ana' } })

  const confirm = fakeFetch(200, { id: 'u', email: 'a@b.co', confirmation_sent_at: '2026-12-16T00:00:00Z' })
  assert.deepEqual(await S.signUpWithEmail(cfg, 'a@b.co', 'password1', 'Ana', undefined, confirm.f), { needsConfirmation: true })
  assert.equal(confirm.calls[0].url, 'https://abc.supabase.co/auth/v1/signup')

  const exists = fakeFetch(422, { error_code: 'user_already_exists', msg: 'User already registered' })
  await assert.rejects(S.signUpWithEmail(cfg, 'a@b.co', 'password1', 'Ana', undefined, exists.f), (e) => e.message === S.MSG.userExists)

  const weak = fakeFetch(422, { error_code: 'weak_password', msg: 'Password should be at least 6 characters.' })
  await assert.rejects(S.signUpWithEmail(cfg, 'a@b.co', 'p', 'Ana', undefined, weak.f), (e) => e.message === S.MSG.weakPassword)
})

test('requestPasswordReset posts email + redirect_to; 429 is a rate limit', async () => {
  const ok = fakeFetch(200, {})
  await S.requestPasswordReset(cfg, 'a@b.co', 'https://chrono.example/', ok.f)
  assert.equal(ok.calls[0].url, 'https://abc.supabase.co/auth/v1/recover')
  assert.deepEqual(ok.calls[0].body, { email: 'a@b.co', redirect_to: 'https://chrono.example/' })

  const limited = fakeFetch(429, { error_code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' })
  await assert.rejects(S.requestPasswordReset(cfg, 'a@b.co', 'x', limited.f), (e) => e.message === S.MSG.rateLimited)
})

test('updatePassword sends the recovery bearer token', async () => {
  const ok = fakeFetch(200, { id: 'u' })
  await S.updatePassword(cfg, 'recovery-at', 'newpassword', ok.f)
  assert.equal(ok.calls[0].url, 'https://abc.supabase.co/auth/v1/user')
  assert.equal(ok.calls[0].init.method, 'PUT')
  assert.equal(ok.calls[0].init.headers.Authorization, 'Bearer recovery-at')
  assert.deepEqual(ok.calls[0].body, { password: 'newpassword' })
})

test('raw GoTrue text never reaches the message', async () => {
  const odd = fakeFetch(500, { msg: 'pq: relation "auth.users" <script>' })
  await assert.rejects(S.signInWithPassword(cfg, 'a@b.co', 'x', odd.f), (e) => e.message === S.MSG.generic && !e.message.includes('auth.users'))
  const html = async () => new Response('<html>502</html>', { status: 502 })
  await assert.rejects(S.signInWithPassword(cfg, 'a@b.co', 'x', html), (e) => e.message === S.MSG.generic)
})

test('extractOAuthCallback: PKCE code, native deep link, opt-out of bare codes', () => {
  assert.deepEqual(S.extractOAuthCallback('https://chrono.example/?code=abc-123_x'), { kind: 'code', code: 'abc-123_x' })
  assert.deepEqual(S.extractOAuthCallback('chronoweave://auth/callback?code=abc-123_x'), { kind: 'code', code: 'abc-123_x' })
  assert.equal(S.extractOAuthCallback('https://chrono.example/?code=abc-123_x', { acceptCode: false }), null)
  assert.deepEqual(S.extractOAuthCallback('chronoweave://auth/callback?code=abc-123_x', { acceptCode: false }), { kind: 'code', code: 'abc-123_x' })
  assert.deepEqual(S.extractOAuthCallback('http://127.0.0.1:43210/auth/callback?code=desk-pkce_1', { acceptCode: false }), { kind: 'code', code: 'desk-pkce_1' })
  assert.deepEqual(S.extractOAuthCallback('http://127.0.0.1:43210/auth/callback?error=access_denied'), { kind: 'error', message: S.MSG.cancelled })
  assert.equal(S.extractOAuthCallback('https://chrono.example/#/temporizadores'), null)
  assert.equal(S.extractOAuthCallback('not a url'), null)
})

test('extractOAuthCallback: implicit tokens are Supabase-only', () => {
  const recovery = S.extractOAuthCallback('https://chrono.example/#access_token=at1&expires_at=1&expires_in=3600&refresh_token=r&token_type=bearer&type=recovery')
  assert.deepEqual(recovery, { kind: 'token', accessToken: 'at1', type: 'recovery' })
  const signup = S.extractOAuthCallback('https://chrono.example/#access_token=at2&expires_at=9&refresh_token=r&token_type=bearer&type=signup')
  assert.deepEqual(signup, { kind: 'token', accessToken: 'at2', type: 'signup' })
  // The sync server's own Google fragment keeps its existing handler.
  assert.equal(S.extractOAuthCallback('https://chrono.example/#access_token=a&refresh_token=b&token_type=Bearer&expires_in=900'), null)
  // A GoTrue-issued JWT is recognised even without the extra fields.
  const payload = Buffer.from(JSON.stringify({ iss: 'https://abc.supabase.co/auth/v1', sub: 'u' })).toString('base64url')
  const jwt = `h.${payload}.s`
  assert.deepEqual(S.extractOAuthCallback(`https://chrono.example/#access_token=${jwt}&refresh_token=b`), { kind: 'token', accessToken: jwt, type: null })
})

test('extractOAuthCallback: errors become calm Spanish copy', () => {
  const expired = S.extractOAuthCallback(
    'https://chrono.example/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
  )
  assert.deepEqual(expired, { kind: 'error', message: S.MSG.linkExpired })
  const denied = S.extractOAuthCallback('chronoweave://auth/callback?error=access_denied&error_description=User+denied')
  assert.deepEqual(denied, { kind: 'error', message: S.MSG.cancelled })
  const raw = S.extractOAuthCallback('https://chrono.example/?error=server_error&error_description=Database+error+saving+new+user')
  assert.deepEqual(raw, { kind: 'error', message: S.MSG.generic })
  // The sync server's `#error=` (no description/code) is not ours.
  assert.equal(S.extractOAuthCallback('https://chrono.example/#error=google_failed'), null)
})

test('stripCallbackParams keeps unrelated query and hash routes', () => {
  assert.equal(S.stripCallbackParams('https://chrono.example/?code=abc&keep=1'), '/?keep=1')
  assert.equal(S.stripCallbackParams('https://chrono.example/?code=abc#/reportes'), '/#/reportes')
  assert.equal(S.stripCallbackParams('https://chrono.example/#access_token=a&type=recovery'), '/')
  assert.equal(S.stripCallbackParams('https://chrono.example/?error=x&error_description=y'), '/')
})
