import { usePublicText, usePublicLang } from '../../lib/publicLang'
import { PublicLanguage } from '../legal/PublicLanguage'
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { Icon } from '../../components/Icon'
import { isTauri } from '../../lib/api'
import { setThemeMode } from '../../lib/store'
import { contact, documents, englishDocuments, updated, type LegalRoute } from './legalContent'
import './LegalPage.css'

export function readLegalRoute(): LegalRoute | null {
  const path = location.hash.startsWith('#/') ? location.hash.slice(1) : location.pathname
  switch (path.replace(/\/$/, '')) {
    case '/privacidad':
    case '/privacy': return 'privacidad'
    case '/terminos':
    case '/terms': return 'terminos'
    default: return null
  }
}

export function LegalLink({ page, children, current }: { page: LegalRoute; children: ReactNode; current?: boolean }) {
  const lang = usePublicLang()
  const slug = lang === 'es' ? page : page === 'privacidad' ? 'privacy' : 'terms'
  const href = isTauri() ? '#/' + page : '/' + slug
  return (
    <a href={href} aria-current={current ? 'page' : undefined} onClick={event => {
      if (isTauri() || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      if (current) return
      history.pushState(null, '', href)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }}>{children}</a>
  )
}

export default function LegalPage({ page, signedIn }: { page: LegalRoute; signedIn: boolean }) {
  const t = usePublicText()
  const lang = usePublicLang()
  const { title, intro, sections } = (lang === 'es' ? documents : englishDocuments)[page]
  const [dark, setDark] = useState(document.documentElement.dataset.theme === 'dark')
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme === 'dark'))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    document.title = title + ' · ChronoWeave'
  }, [title])
  useLayoutEffect(() => {
    window.scrollTo(0, 0)
    document.getElementById('legal-title')?.focus({ preventScroll: true })
  }, [page])
  const home = (isTauri() ? '' : '/') + (signedIn ? '#/temporizadores' : isTauri() ? '#/' : '')
  return (
    <div className="cw-legal">
      <header>
        <a href={home}><Icon name="arrow_back" size={20} /><img width="32" height="32" src="/favicon.svg" alt="" />ChronoWeave</a>
        <PublicLanguage />
        <button aria-label={dark ? t('Usar tema claro', 'Use light theme') : t('Usar tema oscuro', 'Use dark theme')} onClick={() => setThemeMode(dark ? 'light' : 'dark', false)}>
          <Icon name={dark ? 'light_mode' : 'dark_mode'} size={22} />
        </button>
      </header>
      <main>
        <nav aria-label={t('Documentos legales', 'Legal documents')}>
          <LegalLink page="privacidad" current={page === 'privacidad'}>{t('Privacidad', 'Privacy')}</LegalLink>
          <LegalLink page="terminos" current={page === 'terminos'}>{t('Términos de Uso', 'Terms of Service')}</LegalLink>
        </nav>
        <h1 id="legal-title" tabIndex={-1}>{title}</h1>
        <time dateTime="2026-12-16">{lang === 'es' ? 'Última actualización · ' + updated : 'Last updated · December 16, 2026'}</time>
        <p>{intro}</p>
        <div className="legal-body">
          <nav aria-label={t('En esta página', 'On this page')}>
            {sections.map(({ title }, i) => (
              <button key={title} onClick={() => {
                const heading = document.getElementById('legal-' + i)
                heading?.scrollIntoView()
                heading?.focus({ preventScroll: true })
              }}><span>0{i + 1}</span>{title}</button>
            ))}
          </nav>
          <article>
            {sections.map((section, i) => (
              <section key={section.title}>
                <h2 id={'legal-' + i} tabIndex={-1}>{section.title}</h2>
                {section.paragraphs.map(text => typeof text === 'string' ? <p key={text}>{text}</p> : (
                  <p key={text.href}>{text.before}<a href={text.href} target="_blank" rel="noopener noreferrer">{text.label}</a>{text.after}</p>
                ))}
                {section.contactPrompt && <p>{section.contactPrompt} <a href={'mailto:' + contact}>{contact}</a>.</p>}
              </section>
            ))}
            <a href={home}>← {signedIn ? t('Volver a la aplicación', 'Back to the app') : t('Volver a ChronoWeave', 'Back to ChronoWeave')}</a>
          </article>
        </div>
      </main>
    </div>
  )
}
