// What has been downloaded, kept in localStorage so every window of the app sees the same list.

const KEY = 'ytdlp.history'
const LIMIT = 200
const listeners = new Set()

export function loadHistory() {
  try {
    const items = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(items) ? items : []
  } catch {
    return []
  }
}

function store(items) {
  try {
    localStorage.setItem(KEY, JSON.stringify(items.slice(0, LIMIT)))
  } catch {}
  for (const listener of listeners) listener(items)
}

export function addHistory(entry) {
  const items = loadHistory().filter((item) => !(item.root === entry.root && item.path === entry.path))
  items.unshift(entry)
  store(items)
  return items
}

export function removeHistory(entry) {
  const items = loadHistory().filter((item) => !(item.root === entry.root && item.path === entry.path))
  store(items)
  return items
}

export function findHistory(name) {
  return loadHistory().find((item) => item.path === name || item.name === name)
}

export function onHistoryChange(listener) {
  listeners.add(listener)
  const onStorage = (event) => {
    if (event.key === KEY) listener(loadHistory())
  }
  addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    removeEventListener('storage', onStorage)
  }
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 100 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}

export function formatClock(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0))
  const hours = Math.floor(value / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  const rest = value % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`
}
