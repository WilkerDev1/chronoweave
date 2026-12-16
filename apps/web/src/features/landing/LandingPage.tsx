import { usePublicText } from '../../lib/publicLang'
import { PublicLanguage } from '../legal/PublicLanguage'
import { LegalLink } from '../legal/LegalPage'
import { useEffect, useState } from 'react'
import { Icon } from '../../components/Icon'
import { setThemeMode } from '../../lib/store'
import { GoogleMark } from '../auth/AuthScreen'
import { PomodoroDemo } from './PomodoroDemo'
import { Showcase, Watch } from './Showcase'
import { useMotion } from './motion'
import './LandingPage.css'

type Access = {
  onGoogle?: () => void
  busy: boolean
  error?: string
  canRegister: boolean
}

const repo = 'https://github.com/WilkerDev1/chronoweave'
const devicesFor = (t: ReturnType<typeof usePublicText>) => [
  ['language', 'Web', t('Abrir ahora', 'Open now')],
  ['android', 'Android', t('Descargar APK', 'Download APK')],
  ['watch', 'Wear OS', t('Descargar APK', 'Download APK')],
  ['desktop_windows', 'Linux', t('Descargar .deb', 'Download .deb')],
] as const

function Actions({ onGoogle, busy, error, canRegister }: Access) {
  const t = usePublicText()
  return (
    <>
      <div className="lp-actions">
        {onGoogle ? (
          <button className="cw-button" disabled={busy} onClick={onGoogle}><GoogleMark />{t('Continuar con Google', 'Continue with Google')}</button>
        ) : canRegister && (
          <a className="cw-button" href="./#/registro">{t('Crear cuenta gratis', 'Create a free account')} <Icon name="arrow_forward" size={20} /></a>
        )}
        <a className={onGoogle || canRegister ? 'lp-secondary' : 'cw-button'} href="./#/entrar">{t('Iniciar sesión', 'Sign in')}</a>
      </div>
      {error && <p className="form-error" role="alert">{t(error, 'Could not open Google sign-in. Please try again.')}</p>}
    </>
  )
}

function DocsLink() {
  const t = usePublicText()
  return <a href="#/docs" target="_blank" rel="noopener">{t('Documentación', 'Documentation')} <Icon name="arrow_outward" size={17} /></a>
}

function Header({ canRegister }: Pick<Access, 'canRegister'>) {
  const t = usePublicText()
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark')
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const sync = () => setDark(document.documentElement.dataset.theme === 'dark')
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return (
    <header className="nav lp-header" onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        setOpen(false)
        document.getElementById('lp-menu')?.focus()
      }
    }} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <div className="wrap lp-wrap">
        <a className="skip-link" href="#main">{t('Saltar al contenido', 'Skip to content')}</a>
        <a href="#main" className="lp-logo" onClick={() => setOpen(false)}><img src="/favicon.svg" alt="" width="36" height="36" />ChronoWeave</a>
        <nav aria-label="ChronoWeave" id="lp-nav" data-open={open} onClick={() => setOpen(false)}>
          <a href="#funciones">{t('Funciones', 'Features')}</a>
          <a href="#reloj">Wear OS</a>
          <LegalLink page="privacidad">{t('Privacidad', 'Privacy')}</LegalLink>
          <a href="#descargas">{t('Descargas', 'Downloads')}</a>
          <DocsLink />
          {canRegister && <a className="lp-register" href="./#/registro">{t('Empezar gratis', 'Start free')}</a>}
          <a className="lp-mobile" href="./#/entrar">{t('Iniciar sesión', 'Sign in')}</a>
        </nav>
        <PublicLanguage />
        <button className="lp-theme" aria-label={dark ? t('Usar tema claro', 'Use light theme') : t('Usar tema oscuro', 'Use dark theme')} onClick={() => setThemeMode(dark ? 'light' : 'dark', false)}>
          <Icon name={dark ? 'light_mode' : 'dark_mode'} size={22} />
        </button>
        {canRegister && <a className="lp-login" href="./#/entrar">{t('Iniciar sesión', 'Sign in')}</a>}
        <a href={canRegister ? './#/registro' : './#/entrar'} className="cw-button">{canRegister ? t('Empezar gratis', 'Start free') : t('Iniciar sesión', 'Sign in')}</a>
        <button className="lp-mobile" id="lp-menu" aria-controls="lp-nav" aria-expanded={open} aria-label={open ? t('Cerrar menú', 'Close menu') : t('Abrir menú', 'Open menu')} onClick={() => {
          if (!open) requestAnimationFrame(() => document.querySelector<HTMLElement>('#lp-nav a')?.focus())
          setOpen(!open)
        }}>
          <Icon name={open ? 'close' : 'menu'} />
        </button>
      </div>
    </header>
  )
}

/** Two bundles of threads follow different tangents, crossing under the dial. */
function weave(t: number) {
  let sage = '', copper = ''
  for (let i = 0; i < 28; i++) {
    const lift = Math.round(340 * Math.sin(t * .46 + i * .07)) / 10
    const bend = Math.round(430 * Math.sin(t * .35 - i * .045)) / 10
    sage += `M-10 ${746 + i * 2} C310 ${632 + i * 6 + lift} 510 ${974 - i * 10} 835 ${519 + i * 3 + bend} S1280 ${41 + i * 8 + lift} 1450 ${172 - i * 5 - bend}`
    copper += `M-10 ${784 - i * 3} C290 ${880 - i * 6 - bend} 565 ${521 + i * 9 + lift} 838 ${636 - i * 7} S1210 ${291 + i * 10 - bend} 1450 ${330 + i * 7 + lift}`
  }
  return [sage, copper]
}

const initial = weave(0)
function drift(node: SVGSVGElement, t: number) {
  weave(t).forEach((path, i) => node.children[i].setAttribute('d', path))
}

function Threads() {
  const ref = useMotion(drift)
  return (
    <svg ref={ref} className="layer lp-weave" viewBox="0 0 1440 820" preserveAspectRatio="none" aria-hidden="true" fill="none">
      <path stroke="var(--cw-secondary)" d={initial[0]} />
      <path stroke="var(--cw-primary)" d={initial[1]} />
    </svg>
  )
}

const flowFor = (t: ReturnType<typeof usePublicText>) => [
  ['watch', t('Reloj con Wear OS', 'Wear OS watch'), t('Inicia una sesión de lectura con un toque. Si ya habías empezado, ajusta la hora de inicio.', 'Start a reading session with one tap. Already reading? Adjust the start time.')],
  ['bluetooth', 'Android', t('Vincula el reloj por Bluetooth sin teclear códigos. Pausa o detén la sesión desde la notificación.', 'Pair your watch over Bluetooth without entering a code. Pause or stop from the notification.')],
  ['menu_book', t('Bitácora', 'Journal'), t('Busca el bloque en El hilo del día y añade una foto de tus apuntes o una nota de voz.', 'Find the session in the thread of your day and add a photo of your notes or a voice memo.')],
  ['insights', t('Reportes y metas', 'Reports and goals'), t('Consulta tu meta semanal y usa la matriz de 7 × 24 para ver a qué horas sueles leer.', 'Check your weekly goal and use the 7 × 24 matrix to see when you usually read.')],
]

function Workflow() {
  const t = usePublicText()
  return (
    <section className="lp-flow">
      <div className="wrap lp-wrap">
        <h2>{t('Cómo se conecta todo', 'How it all fits together')}</h2>
        <ol>
          {flowFor(t).map(([icon, name, description]) => (
            <li key={icon}>
              <Icon name={icon} size={28} />
              <h3>{name}</h3>
              <p>{description}</p>
            </li>
          ))}
        </ol>
        <p>{t('En el escritorio, pulsa', 'On desktop, press')} <kbd>Ctrl</kbd> + <kbd>K</kbd> {t('para saltar de la Bitácora a tus reportes.', 'to jump from your journal to your reports.')}</p>
        <a href="#/docs/wear" target="_blank" rel="noopener">{t('Cómo vincular tu reloj', 'How to pair your watch')} <Icon name="arrow_outward" size={18} /></a>
      </div>
    </section>
  )
}

export default function LandingPage(access: Access) {
  const t = usePublicText()
  const devices = devicesFor(t)
  const title = t('Tu tiempo, en claro.', 'Your time, in the clear.')
  useEffect(() => { document.title = title + ' · ChronoWeave' }, [title])
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        entry.target.classList.add('lp-in')
        observer.unobserve(entry.target)
      }
    })
    document.querySelectorAll('.lp-grid article, .lp-flow li, .lp-wrist, .lp-downloads a').forEach(el => observer.observe(el))
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const id = location.hash.slice(1)
    if (!id) return
    const frame = requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView())
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <div className="lp">
      <Header canRegister={access.canRegister} />
      <main id="main" tabIndex={-1}>
        <section className="hero lp-hero" data-enter="">
          <Threads />
          <div className="wrap lp-wrap">
            <div className="lp-copy">
              <div className="lp-eyebrow"><Icon name="avg_pace" size={22} />{t('Registro personal del tiempo', 'Personal time tracking')}</div>
              <h1>{t('Tu tiempo,', 'Your time,')} <em>{t('en claro.', 'in the clear.')}</em></h1>
              <p>{t('Cronometra tus actividades, organiza la semana y recuerda qué hiciste con notas, fotos y audios.', 'Track your activities, plan your week and remember what you did with notes, photos and audio.')}</p>
              <Actions {...access} />
              <div className="lp-platforms">
                {devices.map(([icon, name]) => <a key={name} href="#descargas"><Icon name={icon} size={18} />{name}</a>)}
              </div>
            </div>
            <PomodoroDemo />
          </div>
        </section>
        <Showcase />
        <Workflow />
        <section id="reloj" className="lp-section lp-wear">
          <div className="wrap lp-wrap">
            <div>
              <div className="lp-eyebrow"><Icon name="watch" />Wear OS</div>
              <h2>{t('El reloj en tu muñeca', 'A timer on your wrist')}</h2>
              <p>{t('¿Ya habías empezado? En relojes compatibles, gira el bisel o la corona hacia la izquierda para sumar minutos o hacia la derecha para restarlos. Marca un momento y vuelve a él desde la bitácora.', 'Already started? On compatible watches, turn the bezel or crown left to add minutes or right to subtract them. Mark a moment and revisit it in your journal.')}</p>
              <div id="privacidad">
                <h3>{t('Tus registros, incluso sin conexión', 'Your entries, even offline')}</h3>
                <p>{t('El reloj guarda cada cambio y lo sincroniza por Bluetooth cuando tu teléfono Android está cerca.', 'Your watch saves each change and syncs over Bluetooth when your Android phone is nearby.')}</p>
                <p>{t('En Android y Linux puedes trabajar sin cuenta. La web requiere conexión. El servidor de sincronización es abierto y puedes alojarlo tú.', 'Use Android and Linux without an account. The web app requires a connection. The sync server is open source and you can host it yourself.')}</p>
                <a href={repo}><Icon name="verified_user" size={20} />{t('Sin rastreo publicitario', 'No ad tracking')} <Icon name="arrow_outward" size={18} /></a>
              </div>
            </div>
            <Watch />
          </div>
        </section>
        <section id="descargas" className="lp-section lp-end">
          <div className="wrap lp-wrap">
            <h2>{t('ChronoWeave en tus dispositivos', 'ChronoWeave on your devices')}</h2>
            <div className="lp-downloads">
              {devices.map(([icon, name, text]) => (
                <a key={name} href={name === 'Web' ? './#/entrar' : repo + '/releases/latest'}>
                  <Icon name={icon} size={30} /><strong>{name}</strong>
                  <span>{text} <Icon name="arrow_outward" size={18} /></span>
                </a>
              ))}
            </div>
            <div className="lp-close">
              <Threads />
              <h3>{t('¿A qué vas a dedicar los próximos 25 minutos?', 'How will you spend the next 25 minutes?')}</h3>
              <Actions {...access} />
            </div>
            <footer>
              <a href="#main" className="lp-logo"><img src="/favicon.svg" alt="" width="32" height="32" />ChronoWeave</a>
              <LegalLink page="privacidad">{t('Privacidad', 'Privacy')}</LegalLink>
              <LegalLink page="terminos">{t('Términos de Uso', 'Terms of Service')}</LegalLink>
              <DocsLink />
              <a href={repo}>GitHub <Icon name="arrow_outward" size={18} /></a>
            </footer>
          </div>
        </section>
      </main>
    </div>
  )
}
