// How a format is written down, in the page and in the answers to the system agent.

export function formatName(format) {
  if (!format) return ''
  if (format.kind === 'auto') return 'auto'
  const ext = String(format.ext ?? '').toUpperCase()
  if (format.height) {
    const fps = Number(format.fps)
    return `${ext} ${format.height}p${fps >= 50 ? ` ${Math.round(fps)}fps` : ''}`.trim()
  }
  if (format.abr) return `${ext} ${Math.round(format.abr)}kbps`
  return ext || String(format.id ?? '')
}

export function formatKind(format, t) {
  if (!format) return ''
  if (format.kind === 'auto') return t('bestKind')
  if (format.kind === 'progressive') return t('kindProgressive')
  if (format.kind === 'video') return t('kindVideo')
  return t('kindAudio')
}

/** The rows the format table offers: the best-quality pick first, then every video format. */
export function videoChoices(info) {
  const formats = (info?.formats ?? []).filter((format) => format.kind !== 'audio')
  return [{ id: 'best', kind: 'auto', ext: 'mp4' }, ...formats]
}
