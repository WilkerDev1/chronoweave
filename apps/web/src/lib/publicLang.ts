import { useLayoutEffect, useSyncExternalStore } from 'react'

type Lang = 'es' | 'en'
const key = 'cw.lang'
const changed = 'cw:language'
let temporary: Lang | undefined

function readLang(): Lang {
  if (temporary) return temporary
  try {
    const saved = localStorage.getItem(key)
    if (saved === 'es' || saved === 'en') return saved
  } catch { /* Storage may be disabled. */ }
  return [...(navigator.languages ?? []), navigator.language].some(code => /^es\b/i.test(code)) ? 'es' : 'en'
}

function subscribe(update: () => void) {
  window.addEventListener(changed, update)
  window.addEventListener('storage', update)
  window.addEventListener('languagechange', update)
  return () => {
    window.removeEventListener(changed, update)
    window.removeEventListener('storage', update)
    window.removeEventListener('languagechange', update)
  }
}

export function setPublicLang(lang: Lang) {
  try {
    localStorage.setItem(key, lang)
    temporary = undefined
  } catch { temporary = lang }
  window.dispatchEvent(new Event(changed))
}

export function usePublicLang() {
  return useSyncExternalStore(subscribe, readLang)
}

export function useDocumentLang() {
  const lang = usePublicLang()
  useLayoutEffect(() => {
    const previous = document.documentElement.lang
    document.documentElement.lang = lang
    return () => { document.documentElement.lang = previous }
  }, [lang])
  return lang
}

export function usePublicText() {
  const lang = usePublicLang()
  return (es: string, en: string) => lang === 'es' ? es : en
}
