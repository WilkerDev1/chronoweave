import { setPublicLang, useDocumentLang } from '../../lib/publicLang'
import './PublicLanguage.css'

export function PublicLanguage() {
  const lang = useDocumentLang()
  return (
    <button type="button" className="cw-lang" data-lang={lang}
      aria-label={lang === 'es' ? 'Cambiar a inglés' : 'Switch to Spanish'}
      onClick={() => setPublicLang(lang === 'es' ? 'en' : 'es')}>
      <span>ES</span> / <span>EN</span>
    </button>
  )
}
