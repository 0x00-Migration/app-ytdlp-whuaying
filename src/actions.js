// What the system agent may ask of this app. Every handler runs in the page, the same code path
// the buttons use, so what the agent does is what a person can do.

import { actions } from 'acde:actions'
import { probeUrl } from './backend.js'
import { runDownload } from './download.js'
import { formatKind, formatName } from './format.js'
import { addHistory, findHistory, loadHistory } from './history.js'
import { t } from './i18n.js'
import { openSaved } from './store.js'

const badArgs = (message) => ({ error: { code: 'bad_args', message } })

function readUrl(args) {
  const value = typeof args?.url === 'string' ? args.url.trim() : ''
  return value.length ? value : null
}

function remember(saved, kind, title, formatLabel) {
  addHistory({
    id: saved.job?.id,
    root: saved.root,
    path: saved.path,
    size: saved.size,
    createdAt: Date.now(),
    kind,
    title: title || saved.job?.title || saved.path,
    formatLabel,
  })
}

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

function report(call, job) {
  const percent = Math.max(0, Math.min(100, Number(job.percent) || 0))
  const stage = t(STAGE_KEYS[job.stage] ?? 'stageDownloading')
  call.progress(Math.min(0.98, percent / 100), `${Math.round(percent)}% · ${stage}`)
}

actions.handle('probe_video', async (args) => {
  const url = readUrl(args)
  if (!url) return badArgs('url is required: the video address to read')
  try {
    const info = await probeUrl(url)
    return {
      ok: true,
      output: {
        url: info.url,
        title: info.title,
        duration: info.duration,
        uploader: info.uploader === 'sample' ? null : info.uploader,
        formats: (info.formats ?? []).map((format) => ({
          id: format.id,
          label: `${formatName(format)} · ${formatKind(format, t)}`,
          kind: format.kind,
          ext: format.ext,
          height: format.height,
          filesize: format.filesize,
        })),
      },
    }
  } catch (error) {
    return { error: { code: error?.code ?? 'probe_failed', message: error?.message ?? 'could not read the link' } }
  }
})

async function download(args, call, kind) {
  const url = readUrl(args)
  if (!url) return badArgs('url is required: the address to download')
  const formatId = typeof args.formatId === 'string' ? args.formatId.trim() : ''
  try {
    const info = await probeUrl(url).catch(() => null)
    const chosen = info?.formats?.find((format) => String(format.id) === formatId) ?? null
    const body = {
      url,
      kind,
      formatId: formatId || 'best',
      hasAudio: chosen?.kind === 'progressive',
      formatLabel: chosen ? `${formatName(chosen)} · ${formatKind(chosen, t)}` : kind === 'audio' ? 'MP3' : t('bestFormat'),
      title: info?.title ?? '',
    }
    const saved = await runDownload(body, {
      onProgress: (job) => report(call, job),
      onJobReady: (cancel) => {
        if (call.signal.aborted) cancel()
        else call.signal.addEventListener('abort', cancel, { once: true })
      },
    })
    remember(saved, kind, body.title, body.formatLabel)
    return {
      ok: true,
      output: { name: saved.path, path: `${saved.root}:${saved.path}`, root: saved.root, size: saved.size },
    }
  } catch (error) {
    if (error?.code === 'cancelled') return { error: { code: 'cancelled', message: 'the download was cancelled' } }
    return { error: { code: error?.code ?? 'download_failed', message: error?.message ?? 'the download failed' } }
  }
}

actions.handle('download_video', (args, call) => download(args, call, 'video'))
actions.handle('download_audio', (args, call) => download(args, call, 'audio'))

actions.handle('list_downloads', (args) => {
  const requested = Number(args?.limit)
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(200, Math.floor(requested)) : 20
  const items = loadHistory()
    .slice(0, limit)
    .map((entry) => ({
      name: entry.path,
      path: `${entry.root}:${entry.path}`,
      size: entry.size,
      createdAt: entry.createdAt,
      kind: entry.kind,
    }))
  return { ok: true, output: { items } }
})

actions.handle('open_download', async (args) => {
  const name = typeof args?.name === 'string' ? args.name.trim() : ''
  if (!name) return badArgs('name is required: the file name list_downloads returned')
  const entry = findHistory(name)
  if (!entry) return { error: { code: 'not_found', message: `no download named ${name}` } }
  try {
    await openSaved(entry)
    return { ok: true, output: { opened: true } }
  } catch (error) {
    return { error: { code: 'open_failed', message: error?.message ?? 'no app opened the file' } }
  }
})
