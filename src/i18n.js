import en from './locales/en.js'
import zh from './locales/zh.js'

const catalogs = { en, zh }
const STORE = 'ytdlp.locale'

function pick(tag) {
  if (tag && tag in catalogs) return tag
  try {
    const { language } = new Intl.Locale(tag ?? '')
    if (language in catalogs) return language
  } catch {}
  return 'en'
}

let saved = null
try {
  saved = localStorage.getItem(STORE)
} catch {}

export let locale = pick(saved ?? navigator.language)

export function setLocale(next) {
  if (!(next in catalogs)) return locale
  locale = next
  try {
    localStorage.setItem(STORE, next)
  } catch {}
  document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en'
  return locale
}

export function t(key, values = {}) {
  const text = catalogs[locale]?.[key] ?? en[key] ?? key
  return text.replace(/\{(\w+)\}/g, (all, name) => (name in values ? String(values[name]) : all))
}

export function translate(root = document) {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
  for (const element of root.querySelectorAll('[data-i18n]')) element.textContent = t(element.dataset.i18n)
}
