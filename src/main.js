import './actions.js'
import { health, probeUrl, samples } from './backend.js'
import { runDownload } from './download.js'
import { formatKind, formatName, videoChoices } from './format.js'
import { addHistory, formatBytes, formatClock, loadHistory, onHistoryChange, removeHistory } from './history.js'
import { locale, setLocale, t, translate } from './i18n.js'
import { deleteSaved, openSaved } from './store.js'

const $ = (selector) => document.querySelector(selector)

const STAGE_KEYS = {
  queued: 'stageQueued',
  downloading: 'stageDownloading',
  merging: 'stageMerging',
  converting: 'stageConverting',
  postprocessing: 'stagePostprocessing',
  saving: 'stageSaving',
  done: 'stageDone',
  failed: 'stageFailed',
  cancelled: 'stageCancelled',
}

const state = { info: null, busy: false, cancel: null }

function setMessage(text, tone = 'error') {
  const node = $('#message')
  node.textContent = text ?? ''
  if (text) node.dataset.tone = tone
  else delete node.dataset.tone
}

function describeError(error) {
  const detail = error?.message ?? String(error ?? '')
  const key = `err_${error?.code ?? 'unknown'}`
  const text = t(key, { detail })
  return text === key ? t('err_unknown', { detail }) : text
}

function mode() {
  return document.querySelector('input[name="mode"]:checked')?.value ?? 'video'
}

function currentChoice() {
  const choices = videoChoices(state.info)
  const picked = document.querySelector('input[name="format"]:checked')?.value
  return choices.find((choice) => choice.id === picked) ?? choices[0]
}

// ---------------------------------------------------------------- top bar

function renderHealth(data) {
  const engines = $('#engines')
  engines.replaceChildren()
  for (const [label, info] of [
    ['yt-dlp', data.ytdlp],
    ['ffmpeg', data.ffmpeg],
  ]) {
    const chip = document.createElement('span')
    chip.className = 'chip'
    chip.dataset.state = info?.ok ? 'ok' : 'bad'
    chip.textContent = info?.version ? `${label} ${info.version}` : label
    // Where the program came from matters when something is wrong: the packaged one, or one
    // found on PATH because the package did not carry it.
    chip.title = info?.ok
      ? (info.source === 'vendor' ? t('engineBundled') : t('enginePath'))
      : (info?.detail ?? '')
    engines.append(chip)
  }
}

// ---------------------------------------------------------------- the media card

function renderMedia(info) {
  const card = $('#media')
  const thumb = $('#media-thumb')
  const title = $('#media-title')
  const meta = $('#media-meta')

  title.textContent = info.title || info.url
  meta.replaceChildren()
  const facts = []
  if (info.duration) facts.push(formatClock(info.duration))
  if (info.uploader === 'sample' || info.extractor === 'sample') {
    facts.push(t('sampleSource'))
  } else {
    if (info.uploader) facts.push(info.uploader)
    if (info.extractor) facts.push(info.extractor)
  }
  for (const fact of facts) {
    const span = document.createElement('span')
    span.textContent = fact
    meta.append(span)
  }

  thumb.hidden = true
  thumb.removeAttribute('src')
  if (info.thumbnail) {
    thumb.onload = () => {
      thumb.hidden = false
    }
    thumb.onerror = () => {
      thumb.hidden = true
    }
    thumb.src = info.thumbnail
    thumb.alt = ''
  }
  card.hidden = false
}

// ---------------------------------------------------------------- formats

function renderFormats() {
  const body = $('#format-rows')
  body.replaceChildren()
  const choices = videoChoices(state.info)
  if (!choices.length) {
    setMessage(t('noFormats'))
    return
  }

  choices.forEach((choice, index) => {
    const row = document.createElement('tr')
    row.dataset.kind = choice.kind
    row.dataset.id = choice.id
    row.setAttribute('aria-selected', index === 0 ? 'true' : 'false')

    const pickCell = document.createElement('td')
    pickCell.className = 'col-pick'
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'format'
    radio.value = choice.id
    radio.checked = index === 0
    radio.setAttribute('aria-label', `${formatName(choice)} ${formatKind(choice, t)}`)
    radio.addEventListener('change', () => {
      for (const other of body.querySelectorAll('tr')) other.setAttribute('aria-selected', 'false')
      row.setAttribute('aria-selected', 'true')
    })
    pickCell.append(radio)

    const nameCell = document.createElement('td')
    nameCell.className = 'fmt-name'
    nameCell.textContent = choice.kind === 'auto' ? t('bestFormat') : formatName(choice)
    if (choice.kind === 'auto') nameCell.append(Object.assign(document.createElement('span'), { className: 'tag', textContent: 'auto' }))

    const kindCell = document.createElement('td')
    kindCell.className = 'fmt-kind'
    kindCell.textContent = formatKind(choice, t)

    const sizeCell = document.createElement('td')
    sizeCell.className = 'fmt-size'
    sizeCell.textContent = choice.kind === 'auto' ? '—' : formatBytes(choice.filesize)

    row.append(pickCell, nameCell, kindCell, sizeCell)
    row.addEventListener('click', (event) => {
      if (event.target === radio) return
      radio.checked = true
      radio.dispatchEvent(new Event('change'))
    })
    body.append(row)
  })
}

function applyMode() {
  const audio = mode() === 'audio'
  $('#video-formats').hidden = audio
  $('#audio-note').hidden = !audio
}

// ---------------------------------------------------------------- progress

function showProgress() {
  const bar = $('#progressbar')
  bar.dataset.state = 'running'
  bar.setAttribute('aria-valuenow', '0')
  $('#progress-fill').style.width = '0%'
  $('#progress-line').replaceChildren()
  $('#heading-progress').textContent = t('progressTitle')
  $('#cancel').hidden = false
  $('#progress').hidden = false
  // the card sits below the format table, often under the fold of a small window
  $('#progress').scrollIntoView({ block: 'end', behavior: 'smooth' })
}

function renderProgress(job) {
  const percent = Math.max(0, Math.min(100, Number(job.percent) || 0))
  const bar = $('#progressbar')
  bar.dataset.state = job.state === 'error' ? 'error' : job.state === 'done' ? 'done' : 'running'
  bar.setAttribute('aria-valuenow', String(Math.round(percent)))
  $('#progress-fill').style.width = `${percent}%`

  const line = $('#progress-line')
  line.replaceChildren()
  const add = (text, strong = false) => {
    if (!text) return
    const node = document.createElement(strong ? 'b' : 'span')
    node.textContent = text
    line.append(node)
  }
  add(`${percent.toFixed(percent >= 100 ? 0 : 1)}%`, true)
  add(t(STAGE_KEYS[job.stage] ?? 'stageDownloading'))
  if (job.total) add(`${formatBytes(job.downloaded)} / ${formatBytes(job.total)}`)
  else if (job.downloaded) add(formatBytes(job.downloaded))
  // Keep one slot for the speed even before it is known, so the line does not jump when it
  // starts; yt-dlp reports nothing for the first moments of a download.
  add(job.speed > 0 ? t('speedUnit', { value: (job.speed / 1048576).toFixed(1) }) : '—')
  if (job.eta > 0 && job.state !== 'done') add(t('etaLeft', { value: formatClock(job.eta) }))
}

function renderSaving(written, job) {
  const bar = $('#progressbar')
  bar.dataset.state = 'running'
  bar.setAttribute('aria-valuenow', '100')
  $('#progress-fill').style.width = '100%'
  const line = $('#progress-line')
  line.replaceChildren()
  for (const [text, strong] of [
    [t('stageSaving'), false],
    [job.size ? `${formatBytes(written)} / ${formatBytes(job.size)}` : formatBytes(written), true],
  ]) {
    const node = document.createElement(strong ? 'b' : 'span')
    node.textContent = text
    line.append(node)
  }
}

// ---------------------------------------------------------------- download

async function startDownload() {
  if (state.busy || !state.info) return
  const kind = mode()
  const choice = kind === 'video' ? currentChoice() : null
  const body = {
    url: state.info.url,
    kind,
    formatId: choice?.id ?? 'best',
    hasAudio: choice?.kind === 'progressive',
    formatLabel: choice ? `${formatName(choice)} · ${formatKind(choice, t)}` : 'MP3',
    title: state.info.title ?? '',
  }

  state.busy = true
  $('#download').disabled = true
  setMessage('')
  showProgress()

  try {
    const saved = await runDownload(body, {
      onProgress: renderProgress,
      onSaving: renderSaving,
      onJobReady: (cancel) => {
        state.cancel = cancel
      },
    })
    addHistory({
      id: saved.job?.id,
      root: saved.root,
      path: saved.path,
      size: saved.size,
      createdAt: Date.now(),
      kind,
      title: saved.job?.title ?? body.title,
      formatLabel: body.formatLabel,
    })
    renderHistory()
    $('#progressbar').dataset.state = 'done'
    $('#progress-fill').style.width = '100%'
    $('#heading-progress').textContent = t('stageDone')
    $('#cancel').hidden = true
    const line = $('#progress-line')
    line.replaceChildren()
    const strong = document.createElement('b')
    strong.textContent = t('stageDone')
    const rest = document.createElement('span')
    rest.textContent = `${saved.path} · ${formatBytes(saved.size)}`
    line.append(strong, rest)
    setMessage(t('savedTo', { path: saved.path }), 'info')
  } catch (error) {
    if (error?.code === 'cancelled') {
      setMessage(t('cancelled'), 'info')
      $('#progress').hidden = true
    } else {
      setMessage(describeError(error))
      $('#progressbar').dataset.state = 'error'
      $('#heading-progress').textContent = t('stageFailed')
      $('#cancel').hidden = true
    }
  } finally {
    state.busy = false
    state.cancel = null
    $('#download').disabled = false
  }
}

// ---------------------------------------------------------------- history

function historyItem(entry) {
  const item = document.createElement('li')

  const icon = document.createElement('span')
  icon.className = 'file-icon'
  icon.dataset.kind = entry.kind === 'audio' ? 'audio' : 'video'
  icon.textContent = (String(entry.path).split('.').pop() ?? '?').slice(0, 4).toUpperCase()

  const body = document.createElement('div')
  body.className = 'history-main'
  const name = document.createElement('span')
  name.className = 'history-name'
  name.textContent = entry.path
  name.title = entry.title || entry.path
  const meta = document.createElement('p')
  meta.className = 'history-meta'
  meta.textContent = [
    formatBytes(entry.size),
    new Date(entry.createdAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'short', timeStyle: 'short' }),
  ].join(' · ')
  body.append(name, meta)

  const actions = document.createElement('div')
  actions.className = 'history-actions'

  const openButton = document.createElement('button')
  openButton.type = 'button'
  openButton.textContent = t('openFile')
  openButton.setAttribute('aria-label', `${t('openFile')} ${entry.path}`)
  openButton.addEventListener('click', async () => {
    try {
      await openSaved(entry)
    } catch (error) {
      setMessage(t('openFailed', { detail: error?.message ?? String(error) }))
    }
  })

  const deleteButton = document.createElement('button')
  deleteButton.type = 'button'
  deleteButton.textContent = t('deleteFile')
  // The label carries the question too: the visible word changes to 确认删除, and a screen
  // reader (and a test) must hear the same thing, or the second press looks like the first.
  const labelDelete = () => deleteButton.setAttribute('aria-label', `${deleteButton.textContent} ${entry.path}`)
  labelDelete()
  let armed = false
  let timer = 0
  deleteButton.addEventListener('click', async () => {
    if (!armed) {
      armed = true
      deleteButton.textContent = t('deleteAgain')
      deleteButton.classList.add('danger')
      labelDelete()
      timer = setTimeout(() => {
        armed = false
        deleteButton.textContent = t('deleteFile')
        deleteButton.classList.remove('danger')
        labelDelete()
      }, 4000)
      return
    }
    clearTimeout(timer)
    try {
      await deleteSaved(entry)
    } catch {
      /* the file may already be gone; the entry goes anyway */
    }
    removeHistory(entry)
    renderHistory()
    setMessage(t('deleted', { name: entry.path }), 'info')
  })

  actions.append(openButton, deleteButton)
  item.append(icon, body, actions)
  return item
}

function renderHistory(items = loadHistory()) {
  const list = $('#history')
  list.replaceChildren()
  for (const entry of items) list.append(historyItem(entry))
  $('#history-empty').hidden = items.length > 0
  const total = items.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0)
  $('#history-count').textContent = items.length ? t('historyCount', { count: items.length, size: formatBytes(total) }) : ''
}

// ---------------------------------------------------------------- test clips

let samplesRendered = false

async function renderSamples() {
  if (samplesRendered) return
  samplesRendered = true
  const list = $('#samples')
  try {
    const { items } = await samples()
    list.replaceChildren()
    for (const clip of items) {
      const item = document.createElement('li')

      const video = document.createElement('video')
      video.controls = true
      video.preload = 'metadata'
      video.src = clip.stream
      video.poster = `/api/samples/${clip.file}/poster`
      video.setAttribute('aria-label', clip.title)

      const body = document.createElement('div')
      body.className = 'sample-body'
      const title = document.createElement('span')
      title.className = 'sample-title'
      title.textContent = clip.title
      const foot = document.createElement('div')
      foot.className = 'sample-foot'
      const address = document.createElement('span')
      address.className = 'sample-url'
      address.textContent = clip.url
      const use = document.createElement('button')
      use.type = 'button'
      use.className = 'ghost'
      use.textContent = t('useSample')
      use.setAttribute('aria-label', `${t('useSample')} ${clip.title}`)
      use.addEventListener('click', () => {
        $('#url').value = clip.url
        probe(clip.url)
      })
      foot.append(address, use)
      body.append(title, foot)
      item.append(video, body)
      list.append(item)
    }
  } catch (error) {
    setMessage(describeError(error))
  }
}

// ---------------------------------------------------------------- wiring

function showTab(name) {
  const tests = name === 'tests'
  $('#tab-history').setAttribute('aria-selected', String(!tests))
  $('#tab-tests').setAttribute('aria-selected', String(tests))
  $('#pane-history').hidden = tests
  $('#pane-tests').hidden = !tests
  if (tests) renderSamples()
}

async function probe(url) {
  const value = String(url ?? $('#url').value ?? '').trim()
  if (!value || state.busy) return
  $('#probe').disabled = true
  setMessage(t('probing'), 'info')
  // A probe on a real site takes seconds of handshake. Counting them out is what tells the
  // user the app is working rather than stuck.
  const startedAt = Date.now()
  const ticker = setInterval(() => {
    setMessage(t('probingSeconds', { value: Math.round((Date.now() - startedAt) / 1000) }), 'info')
  }, 1000)
  try {
    const info = await probeUrl(value)
    state.info = info
    $('#url').value = value
    renderMedia(info)
    renderFormats()
    applyMode()
    $('#format-area').hidden = false
    setMessage('')
  } catch (error) {
    setMessage(describeError(error))
  } finally {
    clearInterval(ticker)
    $('#probe').disabled = false
  }
}

function wire() {
  translate()
  $('#lang-toggle').textContent = locale === 'zh' ? 'EN' : '中文'
  $('#lang-toggle').addEventListener('click', () => {
    setLocale(locale === 'zh' ? 'en' : 'zh')
    location.reload()
  })

  $('#probe-form').addEventListener('submit', (event) => {
    event.preventDefault()
    probe()
  })

  for (const input of document.querySelectorAll('input[name="mode"]')) input.addEventListener('change', applyMode)

  $('#download').addEventListener('click', startDownload)

  $('#cancel').addEventListener('click', () => {
    if (state.cancel) state.cancel()
    else if (state.busy) setMessage(t('cancelled'), 'info')
  })

  $('#tab-history').addEventListener('click', () => showTab('history'))
  $('#tab-tests').addEventListener('click', () => showTab('tests'))

  renderHistory()
  onHistoryChange((items) => renderHistory(items))
}

wire()
health()
  .then(renderHealth)
  .catch((error) => setMessage(describeError(error)))
