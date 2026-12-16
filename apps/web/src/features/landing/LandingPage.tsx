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
const devices = [
  ['language', 'Web', 'Abrir ahora'],
  ['android', 'Android', 'Descargar APK'],
  ['watch', 'Wear OS', 'Descargar APK'],
  ['desktop_windows', 'Linux', 'Descargar .deb'],
] as const

function Actions({ onGoogle, busy, error, canRegister }: Access) {
  return (
    <>
      <div className="lp-actions">
        {onGoogle ? (
          <button className="cw-button" disabled={busy} onClick={onGoogle}><GoogleMark />Continuar con Google</button>
        ) : canRegister && (
          <a className="cw-button" href="./#/registro">Crear cuenta gratis <Icon name="arrow_forward" size={20} /></a>
        )}
        <a className={onGoogle || canRegister ? 'lp-secondary' : 'cw-button'} href="./#/entrar">Iniciar sesión</a>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </>
  )
}

function DocsLink() {
  return <a href="#/docs" target="_blank" rel="noopener">Documentación <Icon name="arrow_outward" size={17} /></a>
}

function Header({ canRegister }: Pick<Access, 'canRegister'>) {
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
        <a className="skip-link" href="#main">Saltar al contenido</a>
        <a href="#main" className="lp-logo" onClick={() => setOpen(false)}><img src="/favicon.svg" alt="" width="36" height="36" />ChronoWeave</a>
        <nav aria-label="ChronoWeave" id="lp-nav" data-open={open} onClick={() => setOpen(false)}>
          <a href="#funciones">Funciones</a>
          <a href="#reloj">Wear OS</a>
          <a href="#privacidad">Privacidad</a>
          <a href="#descargas">Descargas</a>
          <DocsLink />
          {canRegister && <a className="lp-register" href="./#/registro">Empezar gratis</a>}
          <a className="lp-mobile" href="./#/entrar">Iniciar sesión</a>
        </nav>
        <button className="lp-theme" aria-label={dark ? 'Usar tema claro' : 'Usar tema oscuro'} onClick={() => setThemeMode(dark ? 'light' : 'dark', false)}>
          <Icon name={dark ? 'light_mode' : 'dark_mode'} size={22} />
        </button>
        {canRegister && <a className="lp-login" href="./#/entrar">Iniciar sesión</a>}
        <a href={canRegister ? './#/registro' : './#/entrar'} className="cw-button">{canRegister ? 'Empezar gratis' : 'Iniciar sesión'}</a>
        <button className="lp-mobile" id="lp-menu" aria-controls="lp-nav" aria-expanded={open} aria-label={open ? 'Cerrar menú' : 'Abrir menú'} onClick={() => {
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

const flow = [
  ['watch', 'Reloj con Wear OS', 'Inicia una sesión de lectura con un toque. Si ya habías empezado, ajusta la hora de inicio.'],
  ['bluetooth', 'Android', 'Vincula el reloj por Bluetooth sin teclear códigos. Pausa o detén la sesión desde la notificación.'],
  ['menu_book', 'Bitácora', 'Busca el bloque en El hilo del día y añade una foto de tus apuntes o una nota de voz.'],
  ['insights', 'Reportes y metas', 'Consulta tu meta semanal y usa la matriz de 7 × 24 para ver a qué horas sueles leer.'],
]

function Workflow() {
  return (
    <section className="lp-flow">
      <div className="wrap lp-wrap">
        <h2>Cómo se conecta todo</h2>
        <ol>
          {flow.map(([icon, name, description]) => (
            <li key={name}>
              <Icon name={icon} size={28} />
              <h3>{name}</h3>
              <p>{description}</p>
            </li>
          ))}
        </ol>
        <p>En el escritorio, pulsa <kbd>Ctrl</kbd> + <kbd>K</kbd> para saltar de la Bitácora a tus reportes.</p>
        <a href="#/docs/wear" target="_blank" rel="noopener">Cómo vincular tu reloj <Icon name="arrow_outward" size={18} /></a>
      </div>
    </section>
  )
}

export default function LandingPage(access: Access) {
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
              <div className="lp-eyebrow"><Icon name="avg_pace" size={22} />Registro personal del tiempo</div>
              <h1>Tu tiempo, <em>en claro.</em></h1>
              <p>Cronometra tus actividades, organiza la semana y recuerda qué hiciste con notas, fotos y audios.</p>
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
              <h2>El reloj en tu muñeca</h2>
              <p>¿Ya habías empezado? En relojes compatibles, gira el bisel o la corona hacia la izquierda para sumar minutos o hacia la derecha para restarlos. Marca un momento y vuelve a él desde la bitácora.</p>
              <div id="privacidad">
                <h3>Tus registros, incluso sin conexión</h3>
                <p>El reloj guarda cada cambio y lo sincroniza por Bluetooth cuando tu teléfono Android está cerca.</p>
                <p>En Android y Linux puedes trabajar sin cuenta. La web requiere conexión. El servidor de sincronización es abierto y puedes alojarlo tú.</p>
                <a href={repo}><Icon name="verified_user" size={20} />Sin rastreo publicitario <Icon name="arrow_outward" size={18} /></a>
              </div>
            </div>
            <Watch />
          </div>
        </section>
        <section id="descargas" className="lp-section lp-end">
          <div className="wrap lp-wrap">
            <h2>ChronoWeave en tus dispositivos</h2>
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
              <h3>¿A qué vas a dedicar los próximos 25 minutos?</h3>
              <Actions {...access} />
            </div>
            <footer>
              <a href="#main" className="lp-logo"><img src="/favicon.svg" alt="" width="32" height="32" />ChronoWeave</a>
              <a href="#privacidad">Privacidad</a>
              <DocsLink />
              <a href={repo}>GitHub <Icon name="arrow_outward" size={18} /></a>
            </footer>
          </div>
        </section>
      </main>
    </div>
  )
}
