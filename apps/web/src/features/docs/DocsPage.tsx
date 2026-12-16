import { usePublicText, usePublicLang } from '../../lib/publicLang'
import { PublicLanguage } from '../legal/PublicLanguage'
import { LegalLink } from '../legal/LegalPage'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CwSelect } from '../../components/CwSelect'
import { Icon } from '../../components/Icon'
import { setThemeMode } from '../../lib/store'
import { guides as spanishGuides, englishGuides, type Section } from './docsContent'
import './DocsPage.css'

const url = (id: string, section?: string) => '#/docs/' + id + (section ? '/' + section : '')
const clean = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const buildIndex = (guides: typeof spanishGuides) => guides.flatMap(guide => guide.sections.map((section, i) => ({
  href: url(guide.id, section.id), title: section.title, guide: guide.label,
  words: clean([i ? '' : guide.title + ' ' + guide.intro, section.title, section.text, section.steps?.join(' '),
    section.gallery?.map(({ title, caption, alt }) => [title, caption, alt].join(' ')).join(' '),
    section.rows?.flat().join(' '), section.example, section.tip, section.note].join(' ')),
})))

const indexes = { es: buildIndex(spanishGuides), en: buildIndex(englishGuides) }

function Search() {
  const t = usePublicText()
  const index = indexes[usePublicLang()]
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  const terms = clean(query.trim()).split(/\s+/)
  const rank = (item: typeof index[number]) => terms.reduce((score, term) =>
    score + (clean(item.title).includes(term) ? 3 : clean(item.guide).includes(term) ? 2 : 0), 0)
  const results = index.filter(item => terms.every(term => item.words.includes(term) || clean(item.guide).includes(term)))
    .sort((a, b) => rank(b) - rank(a))
  const open = !!query.trim()
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        input.current?.focus()
        input.current?.select()
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  function close() {
    setQuery('')
    setPosition(0)
  }
  return (
    <div className="dc-search" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close() }}>
      <Icon name="search" size={22} />
      <input ref={input} role="combobox" aria-expanded={open} aria-controls="dc-results" aria-autocomplete="list"
        aria-activedescendant={open && results.length ? 'dc-option-' + position : undefined}
        aria-label={t('Buscar en la documentación', 'Search documentation')} placeholder={t('Buscar guías, atajos, Wear OS, API…', 'Search guides, shortcuts, Wear OS, API…')} value={query}
        onChange={e => { setPosition(0); setQuery(e.target.value) }}
        onKeyDown={e => {
          if (e.key === 'Escape') { close(); input.current?.blur() }
          if (!open || !results.length) return
          if (e.key === 'Enter') {
            if (location.hash === results[position].href) document.getElementById(location.hash.split('/').at(-1)!)?.scrollIntoView()
            location.hash = results[position].href
            close()
            input.current?.blur()
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const next = (position + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length
            setPosition(next)
            document.getElementById('dc-option-' + next)?.scrollIntoView({ block: 'nearest' })
          }
        }} />
      {open ? <button aria-label={t('Borrar búsqueda', 'Clear search')} onClick={() => { close(); input.current?.focus() }}><Icon name="close" size={19} /></button>
        : <kbd>Ctrl K</kbd>}
      <div id="dc-results" role="listbox" aria-label={t('Resultados', 'Results')} hidden={!open}>
        {open && results.map((item, i) => (
          <a key={item.href} id={'dc-option-' + i} href={item.href} tabIndex={-1}
            onMouseDown={e => e.preventDefault()} onClick={() => { close(); input.current?.blur() }}
            role="option" aria-selected={position === i}>
            <strong>{item.title}</strong><small>{item.guide}</small>
          </a>
        ))}
        {!results.length && <p role="status">{t('Sin resultados. Prueba con «reloj» o «agenda».', 'No results. Try “watch” or “planner”.')}</p>}
      </div>
    </div>
  )
}

function Example({ code }: { code: string }) {
  const t = usePublicText()
  const [status, setStatus] = useState('Copiar')
  const block = useRef<HTMLElement>(null)
  useEffect(() => {
    if (status === 'Copiar') return
    const timer = setTimeout(() => setStatus('Copiar'), 2400)
    return () => clearTimeout(timer)
  }, [status])
  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setStatus('Copiado')
    } catch {
      if (block.current) window.getSelection()?.selectAllChildren(block.current)
      setStatus('Usa Ctrl+C')
    }
  }
  return (
    <div className="dc-example">
      <button onClick={copy} data-copied={status === 'Copiado'} aria-live="polite"><Icon name={status === 'Copiado' ? 'check' : 'content_copy'} size={17} />{status === 'Copiar' ? t('Copiar', 'Copy') : status === 'Copiado' ? t('Copiado', 'Copied') : t('Usa Ctrl+C', 'Use Ctrl+C')}</button>
      <pre><code ref={block}>{code}</code></pre>
    </div>
  )
}

function Content({ section }: { section: Section }) {
  const { id, title, text, gallery, rows, steps, example, tip, note, link } = section
  return (
    <section>
      <h2 id={id} tabIndex={-1}>{title}</h2>
      {text && <p>{text}</p>}
      {gallery && <div className="dc-gallery">
        {gallery.map(({ file, alt, title, caption }) => (
          <figure key={file}>
            <img src={`./docs/wear/${file}`} alt={alt} loading="lazy" />
            <figcaption><strong>{title}</strong>{caption}</figcaption>
          </figure>
        ))}
      </div>}
      {steps && <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>}
      {example && <Example code={example} />}
      {rows && <table aria-label={title}><tbody>
        {rows.map(([name, value]) => <tr key={name}><th scope="row">{name}</th><td>{value}</td></tr>)}
      </tbody></table>}
      {(tip || note) && <aside className="dc-tip" data-note={!!note}><Icon name={note ? 'info' : 'lightbulb'} size={22} />{tip || note}</aside>}
      {link && <a href={link[1]}>{link[0]}<Icon name={link[1].startsWith('#') ? 'arrow_forward' : 'arrow_outward'} size={18} /></a>}
    </section>
  )
}

function Dial() {
  return (
    <svg className="dc-dial" viewBox="0 0 180 180" aria-hidden="true" fill="none">
      {Array.from({ length: 22 }, (_, i) => (
        <ellipse key={i} cx="90" cy="90" rx="83" ry="60" transform={`rotate(${i * 180 / 22} 90 90)`} stroke="currentColor" strokeWidth=".85" />
      ))}
      {Array.from({ length: 36 }, (_, i) => (
        <path key={i} d={i % 3 ? 'M90 38v3' : 'M90 38v8'} transform={`rotate(${i * 10} 90 90)`} stroke="var(--sage)" strokeWidth="2" strokeLinecap="round" />
      ))}
      <path d="M69 77 90 90 115 64" stroke="var(--cw-on-surface)" strokeWidth="4" strokeLinecap="round" />
      <circle cx="90" cy="90" r="6" fill="currentColor" />
    </svg>
  )
}

export default function DocsPage({ hash, signedIn }: { hash: string; signedIn: boolean }) {
  const t = usePublicText()
  const lang = usePublicLang()
  const guides = lang === 'es' ? spanishGuides : englishGuides
  const [, , id, anchor] = hash.split('/')
  const page = Math.max(0, guides.findIndex(g => g.id === id))
  const guide = guides[page]
  const previous = useRef<string>()
  const [active, setActive] = useState(guide.sections[0].id)
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark')
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    document.title = guide.label + (lang === 'es' ? ' · Documentación de ChronoWeave' : ' · ChronoWeave Documentation')
    const headings = guide.sections.map(s => document.getElementById(s.id)!)
    const target = headings.find(h => h.id === anchor)
    if (previous.current !== hash && target) {
      target.scrollIntoView()
      target.focus({ preventScroll: true })
    } else if (previous.current !== hash) {
      window.scrollTo(0, 0)
      if (previous.current && previous.current !== hash) document.getElementById('dc-title')?.focus({ preventScroll: true })
    }
    previous.current = hash
    const track = () => {
      const end = window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2
      const current = end ? headings.at(-1) : headings.findLast(h => h.getBoundingClientRect().top <= 150)
      setActive((current ?? headings[0]).id)
    }
    track()
    window.addEventListener('scroll', track, { passive: true })
    window.addEventListener('resize', track)
    return () => {
      window.removeEventListener('scroll', track)
      window.removeEventListener('resize', track)
    }
  }, [guide, anchor, hash, lang])
  return (
    <div className="dc">
      <header className="dc-header">
        <div className="dc-wrap">
          <a className="dc-brand" href="#/" aria-label={t('Volver a la portada de ChronoWeave', 'Back to the ChronoWeave home page')}>
            <img src="/favicon.svg" alt="" width="34" height="34" /><span>ChronoWeave</span><b>{t('Documentación', 'Documentation')}</b>
          </a>
          <Search key={lang} />
          <LegalLink page="privacidad">Legal</LegalLink>
          <PublicLanguage />
          <button className="dc-theme" aria-label={dark ? t('Usar tema claro', 'Use light theme') : t('Usar tema oscuro', 'Use dark theme')} onClick={() => setThemeMode(dark ? 'light' : 'dark', false)}>
            <Icon name={dark ? 'light_mode' : 'dark_mode'} size={22} />
          </button>
          <a className="cw-button" href={signedIn ? '#/temporizadores' : '#/entrar'}>{signedIn ? t('Abrir app', 'Open app') : t('Iniciar sesión', 'Sign in')}<Icon name="arrow_forward" size={18} /></a>
        </div>
      </header>
      <div className="dc-layout dc-wrap">
        <nav className="dc-side" aria-label={t('Guías', 'Guides')}>
          <a href="#/"><Icon name="arrow_back" size={18} />{t('Portada', 'Home')}</a>
          {guides.map((g, i) => <div key={g.id}>
            {g.group !== guides[i - 1]?.group && <strong>{g.group}</strong>}
            <a aria-current={g === guide ? 'page' : undefined} href={url(g.id)}><Icon name={g.icon} size={20} />{g.label}</a>
          </div>)}
        </nav>
        <CwSelect id="dc-guide" className="dc-picker" label={t('Elegir guía', 'Choose a guide')} hideLabel value={guide.id}
          options={guides.map(g => ({ value: g.id, label: g.label, leading: <Icon name={g.icon} size={20} /> }))}
          onChange={value => { location.hash = url(value) }} />
        <main key={guide.id}>
          <div className="dc-intro">
            <div>
              <div className="dc-crumb">{guide.group}<Icon name="chevron_right" size={17} />{guide.label}</div>
              <h1 id="dc-title" tabIndex={-1}>{guide.title}</h1>
            </div>
            {!page && <Dial />}
          </div>
          <p className="dc-lead">{guide.intro}</p>
          {guide.sections.map(section => <Content key={section.id} section={section} />)}
          <nav className="dc-pages" aria-label={t('Otras guías', 'Other guides')}>
            {[page - 1, page + 1].map(i => guides[i] && <a key={i} href={url(guides[i].id)} rel={i < page ? 'prev' : 'next'}>
              <small>{i < page ? t('← Anterior', '← Previous') : t('Siguiente →', 'Next →')}</small>{guides[i].label}
            </a>)}
          </nav>
          <footer className="cw-legal-links">
            <LegalLink page="privacidad">{t('Privacidad', 'Privacy')}</LegalLink>
            <LegalLink page="terminos">{t('Términos de Uso', 'Terms of Service')}</LegalLink>
          </footer>
        </main>
        <nav className="dc-toc" aria-label={t('En esta página', 'On this page')}>
          <strong>{t('En esta página', 'On this page')}</strong>
          {guide.sections.map(s => <a key={s.id} href={url(guide.id, s.id)} aria-current={s.id === active ? 'location' : undefined}
            onClick={() => document.getElementById(s.id)?.scrollIntoView()}>{s.title}</a>)}
        </nav>
      </div>
    </div>
  )
}
