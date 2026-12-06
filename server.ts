// Backend of the yt-dlp app for Dopame OS.
//
// It is a plain `export default { fetch }` server: the runtime reaches it over the app's own
// socket, so there is no TCP port and no WebSocket. The page talks to it with same-origin
// `fetch('/api/…')` and follows a download over an EventSource stream.
//
// The work itself is done by the yt-dlp and ffmpeg programs shipped in vendor/<platform>/: this
// file starts them, reads the lines they print, and hands files back to the page, which saves
// them into its own folders with `acde:fs`.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLATFORM = `${process.platform}-${process.arch}`
const EXE = process.platform === 'win32' ? '.exe' : ''
const VENDOR = join(HERE, 'vendor', PLATFORM)
const SAMPLES = join(HERE, 'samples')
const DATA = process.env.ACDE_APP_DATA || join(HERE, '.data')
const JOBS = join(DATA, 'jobs')

const encoder = new TextEncoder()

// ---------------------------------------------------------------- the programs

type Tool = { path: string; source: 'vendor' | 'path'; ok: boolean; version: string | null; detail: string | null }

/** yt-dlp wants a real file behind --ffmpeg-location, so a bare name from PATH is not enough. */
function onPath(name: string): string | null {
  const directories = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  for (const directory of directories) {
    if (!directory) continue
    const candidate = join(directory, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

function bundledTool(name: 'yt-dlp' | 'ffmpeg'): Tool {
  const bundled = join(VENDOR, name + EXE)
  const there = existsSync(bundled)
  if (there) {
    // The package is built on whatever machine runs `acdev build`, and Windows keeps no
    // executable bit at all, so a package can arrive here with the program at 644 and
    // `spawn` then fails with EACCES. The repository stores both programs as 100755; this
    // chmod is the second lock, for a build that lost the bit on the way.
    if (process.platform !== 'win32') {
      try {
        chmodSync(bundled, 0o755)
      } catch {
        // Read-only package: nothing to fix here, and probing below reports what is wrong.
      }
    }
    return { path: bundled, source: 'vendor', ok: false, version: null, detail: null }
  }
  return { path: onPath(name + EXE) ?? name, source: 'path', ok: false, version: null, detail: null }
}

function probeTool(item: Tool, args: string[]): Tool {
  const run = spawnSync(item.path, args, { encoding: 'utf8', timeout: 15000 })
  if (run.error) {
    item.detail = String(run.error.message)
    return item
  }
  const text = `${run.stdout ?? ''}\n${run.stderr ?? ''}`.trim()
  const first = text.split('\n').find((line) => line.trim()) ?? ''
  item.ok = run.status === 0 && first.length > 0
  item.version = first.match(/\d{4}\.\d{2}\.\d{2}|\d+\.\d+(\.\d+)?/)?.[0] ?? (first.slice(0, 40) || null)
  if (!item.ok) item.detail = text.slice(0, 300) || `exit ${run.status}`
  return item
}

let toolsPromise: Promise<{ ytdlp: Tool; ffmpeg: Tool }> | null = null

function tools() {
  if (!toolsPromise) {
    toolsPromise = Promise.resolve({
      ytdlp: probeTool(bundledTool('yt-dlp'), ['--version']),
      ffmpeg: probeTool(bundledTool('ffmpeg'), ['-version']),
    })
  }
  return toolsPromise
}

// ---------------------------------------------------------------- the app's own sample videos

type SampleEntry = { file: string; title: string; duration: number; width: number; height: number }

let sampleList: SampleEntry[] | null = null

async function samples(): Promise<SampleEntry[]> {
  if (sampleList) return sampleList
  try {
    const handle = await open(join(SAMPLES, 'manifest.json'), 'r')
    const text = await handle.readFile({ encoding: 'utf8' })
    await handle.close()
    sampleList = JSON.parse(text) as SampleEntry[]
  } catch {
    sampleList = []
  }
  return sampleList
}

async function sampleByFile(file: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(file)) return null
  const entry = (await samples()).find((item) => item.file === file)
  return entry ? { ...entry, path: join(SAMPLES, entry.file) } : null
}

/** The app's own sample video, addressed by a URL the page can play too. */
async function sampleFromUrl(url: string) {
  const trimmed = url.trim()
  const path = /^https?:\/\/acde\.local(\/api\/samples\/[^?#]*)$/i.exec(trimmed)?.[1] ?? (/^\/api\/samples\//.test(trimmed) ? trimmed : null)
  if (!path) return null
  const name = /^\/api\/samples\/([A-Za-z0-9._-]+)\/file$/.exec(path)?.[1]
  return name ? sampleByFile(name) : null
}

// ---------------------------------------------------------------- jobs

type JobState = 'queued' | 'downloading' | 'postprocessing' | 'done' | 'error' | 'cancelled'

type Job = {
  id: string
  url: string
  kind: 'video' | 'audio'
  formatLabel: string
  title: string
  state: JobState
  stage: string
  percent: number
  downloaded: number
  total: number | null
  speed: number | null
  eta: number | null
  file: string | null
  name: string | null
  size: number | null
  mime: string | null
  error: { code: string; detail: string } | null
  startedAt: number
  finishedAt: number | null
  child: ChildProcess | null
  clients: Set<ReadableStreamDefaultController<Uint8Array>>
  timers: Map<ReadableStreamDefaultController<Uint8Array>, ReturnType<typeof setInterval>>
  log: string[]
}

const jobs = new Map<string, Job>()

function publicJob(job: Job) {
  const { child, clients, timers, log, ...rest } = job
  return rest
}

function emit(job: Job) {
  const frame = encoder.encode(`data: ${JSON.stringify(publicJob(job))}\n\n`)
  for (const client of job.clients) {
    try {
      client.enqueue(frame)
    } catch {
      job.clients.delete(client)
    }
  }
}

function finish(job: Job, state: JobState, error: { code: string; detail: string } | null = null) {
  job.state = state
  job.error = error
  job.finishedAt = Date.now()
  job.stage = state === 'done' ? 'done' : state === 'cancelled' ? 'cancelled' : 'failed'
  if (state === 'done') job.percent = 100
  emit(job)
  for (const client of job.clients) {
    try {
      client.close()
    } catch {
      /* already gone */
    }
    const timer = job.timers.get(client)
    if (timer) clearInterval(timer)
  }
  job.clients.clear()
  job.timers.clear()
}

function mimeOf(name: string) {
  return (
    {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.mov': 'video/quicktime',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.opus': 'audio/ogg',
      '.ogg': 'audio/ogg',
      '.wav': 'audio/wav',
      '.flac': 'audio/flac',
      '.aac': 'audio/aac',
    }[extname(name).toLowerCase()] ?? 'application/octet-stream'
  )
}

async function outputOf(dir: string) {
  const entries = await readdir(dir).catch(() => [] as string[])
  const files: string[] = []
  for (const entry of entries) {
    if (entry.endsWith('.part')) continue
    const info = await stat(join(dir, entry)).catch(() => null)
    if (info?.isFile()) files.push(entry)
  }
  if (!files.length) return null
  files.sort((a, b) => (extname(a) === '.mp4' ? -1 : extname(b) === '.mp4' ? 1 : a.localeCompare(b)))
  const name = files[0]
  const info = await stat(join(dir, name))
  return { file: join(dir, name), name, size: info.size }
}

// ---------------------------------------------------------------- downloading

function progressFrom(line: string): Partial<Job> | null {
  if (!line.startsWith('DL|')) return null
  const [, downloaded, total, estimate, speed, eta] = line.split('|')
  const num = (value: string | undefined) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  const got = num(downloaded) ?? 0
  const whole = num(total) ?? num(estimate)
  return {
    downloaded: got,
    total: whole,
    percent: whole ? Math.min(99.5, Math.round((got / whole) * 1000) / 10) : 0,
    speed: num(speed),
    eta: num(eta),
  }
}

async function startYtdlp(job: Job, body: { formatId?: string; hasAudio?: boolean }) {
  const spec = (() => {
    if (job.kind === 'audio') return ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0']
    const id = String(body.formatId ?? '').trim()
    if (!id || id === 'best') return ['-f', 'bv*+ba/b', '--merge-output-format', 'mp4']
    return body.hasAudio ? ['-f', id, '--merge-output-format', 'mp4'] : ['-f', `${id}+ba/b`, '--merge-output-format', 'mp4']
  })()

  const { ytdlp, ffmpeg } = await tools()
  if (!ytdlp.ok) return finish(job, 'error', { code: 'no_ytdlp', detail: ytdlp.detail ?? ytdlp.path })

  const dir = join(JOBS, job.id)
  await mkdir(dir, { recursive: true })
  const args = [
    ...spec,
    '--no-playlist',
    '--newline',
    '--no-colors',
    '--no-warnings',
    '--no-mtime',
    '--progress',
    '--concurrent-fragments',
    '4',
    '--windows-filenames',
    '--progress-template',
    'download:DL|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '--progress-template',
    'postprocess:PP|%(progress.status)s',
    '--print',
    'after_move:FILE:%(filepath)s',
    '-o',
    join(dir, '%(title).120B.%(ext)s'),
  ]
  if (ffmpeg.ok) args.push('--ffmpeg-location', ffmpeg.path)
  args.push(job.url)

  job.state = 'downloading'
  job.stage = 'downloading'
  emit(job)

  const child = spawn(ytdlp.path, args, { cwd: dir, env: process.env })
  job.child = child

  const onLine = (line: string) => {
    const progress = progressFrom(line)
    if (progress) {
      Object.assign(job, progress)
      job.stage = 'downloading'
      emit(job)
      return
    }
    const file = /^FILE:(.+)$/.exec(line.trim())
    if (file) {
      job.file = file[1].trim()
      return
    }
    // yt-dlp prints a "started"/"finished" pair for every postprocessing step: extract, merge, move.
    const stage = /^PP\|(\w+)$/.exec(line.trim())
    if (stage) {
      if (stage[1] === 'started') {
        job.stage = job.kind === 'audio' ? 'converting' : 'merging'
        job.percent = Math.max(job.percent, 99.5)
      } else {
        job.stage = 'postprocessing'
      }
      emit(job)
      return
    }
    if (/\[Merger\]|Merging formats/.test(line)) {
      job.stage = 'merging'
      job.percent = Math.max(job.percent, 99.5)
      emit(job)
    } else if (/\[ExtractAudio\]|Destination:.*\.mp3/.test(line)) {
      job.stage = 'converting'
      job.percent = Math.max(job.percent, 99.5)
      emit(job)
    }
    job.log.push(line)
    if (job.log.length > 40) job.log.shift()
  }

  let buffered = ''
  const consume = (chunk: Buffer) => {
    buffered += chunk.toString('utf8')
    const lines = buffered.split(/\r?\n/)
    buffered = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) onLine(line)
  }
  child.stdout?.on('data', consume)
  child.stderr?.on('data', consume)

  child.on('error', (error) => finish(job, 'error', { code: 'spawn_failed', detail: String(error.message) }))
  child.on('close', async (code, signal) => {
    job.child = null
    if (job.state === 'cancelled') return
    if (signal) return finish(job, 'cancelled')
    if (code !== 0) return finish(job, 'error', { code: 'download_failed', detail: job.log.slice(-6).join('\n') || `yt-dlp exited with ${code}` })
    let found = job.file && existsSync(job.file) ? await stat(job.file).then(() => job.file) : null
    if (!found) {
      const output = await outputOf(dir)
      if (!output) return finish(job, 'error', { code: 'no_output', detail: job.log.slice(-6).join('\n') })
      job.file = output.file
      job.name = output.name
      job.size = output.size
      job.mime = mimeOf(output.name)
      job.title = job.title || output.name
      return finish(job, 'done')
    }
    const info = await stat(found)
    job.file = found
    job.name = found.split(/[\\/]/).pop() ?? 'download'
    job.size = info.size
    job.mime = mimeOf(job.name)
    job.title = job.title || job.name
    finish(job, 'done')
  })
}

/** A sample: the file is already on disk, so it is copied (video) or converted by ffmpeg (MP3). */
async function startSample(job: Job, sample: { path: string; title: string; file: string; duration: number }) {
  const dir = join(JOBS, job.id)
  await mkdir(dir, { recursive: true })
  job.title = sample.title
  job.state = 'downloading'
  job.stage = 'downloading'
  const source = await stat(sample.path)
  job.total = source.size
  const name = job.kind === 'audio' ? `${sample.file.replace(/\.[^.]+$/, '')}.mp3` : sample.file
  const target = join(dir, name)
  emit(job)

  if (job.kind === 'audio') {
    const { ffmpeg } = await tools()
    if (!ffmpeg.ok) return finish(job, 'error', { code: 'no_ffmpeg', detail: ffmpeg.detail ?? ffmpeg.path })
    const child = spawn(
      ffmpeg.path,
      ['-y', '-i', sample.path, '-vn', '-c:a', 'libmp3lame', '-q:a', '0', '-progress', 'pipe:1', '-nostats', target],
      { cwd: dir, env: process.env },
    )
    job.child = child
    let buffered = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      const lines = buffered.split(/\r?\n/)
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const out = /^out_time_ms=(\d+)/.exec(line.trim())
        if (!out) continue
        const seconds = Number(out[1]) / 1_000_000
        job.percent = Math.min(99, Math.round((seconds / (sample.duration || 1)) * 100))
        job.stage = 'converting'
        emit(job)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      job.log.push(chunk.toString('utf8'))
      if (job.log.length > 40) job.log.shift()
    })
    child.on('error', (error) => finish(job, 'error', { code: 'spawn_failed', detail: String(error.message) }))
    child.on('close', async (code) => {
      job.child = null
      if (job.state === 'cancelled') return
      if (code !== 0) return finish(job, 'error', { code: 'convert_failed', detail: job.log.slice(-4).join('\n') })
      const info = await stat(target)
      job.file = target
      job.name = name
      job.size = info.size
      job.mime = mimeOf(name)
      finish(job, 'done')
    })
    return
  }

  const child =
    process.platform === 'win32'
      ? spawn('cmd', ['/c', 'copy', '/y', sample.path, target], { cwd: dir, env: process.env })
      : spawn('cp', [sample.path, target], { cwd: dir, env: process.env })
  job.child = child
  child.on('error', (error) => finish(job, 'error', { code: 'spawn_failed', detail: String(error.message) }))
  child.on('close', async (code) => {
    job.child = null
    if (job.state === 'cancelled') return
    if (code !== 0) return finish(job, 'error', { code: 'copy_failed', detail: `copy exited with ${code}` })
    job.percent = 99.5
    job.stage = 'postprocessing'
    emit(job)
    const info = await stat(target)
    job.file = target
    job.name = name
    job.size = info.size
    job.mime = mimeOf(name)
    finish(job, 'done')
  })
}

// ---------------------------------------------------------------- probing

const VIDEO_EXT = /^(mp4|m4v|webm|mkv|mov|flv|3gp|ts)$/i

/** yt-dlp leaves the codecs null for a plain file behind a URL, so the extension decides. */
function classifyFormat(format: any): 'progressive' | 'video' | 'audio' {
  const vcodec = format.vcodec ?? null
  const acodec = format.acodec ?? null
  const ext = String(format.ext ?? '')
  const hasVideo = vcodec ? vcodec !== 'none' : VIDEO_EXT.test(ext) || Boolean(format.video_ext && format.video_ext !== 'none')
  const hasAudio = acodec ? acodec !== 'none' : format.audio_ext ? format.audio_ext !== 'none' : hasVideo
  if (!hasVideo) return 'audio'
  return hasAudio ? 'progressive' : 'video'
}

function heightOf(format: any): number | null {
  if (Number.isFinite(format.height) && format.height > 0) return Number(format.height)
  const match = /^(\d+)x(\d+)$/.exec(String(format.resolution ?? ''))
  return match ? Number(match[2]) : null
}

async function probe(rawUrl: string) {  const sample = await sampleFromUrl(rawUrl)
  if (sample) {
    const info = await stat(sample.path)
    return {
      kind: 'sample',
      url: rawUrl.trim(),
      title: sample.title,
      uploader: 'sample',
      duration: sample.duration,
      thumbnail: null,
      extractor: 'sample',
      formats: [
        { id: 'sample-video', kind: 'progressive', ext: 'mp4', height: sample.height, width: sample.width, fps: 25, abr: null, filesize: info.size, formatNote: null },
        { id: 'sample-audio', kind: 'audio', ext: 'm4a', height: null, width: null, fps: null, abr: 96, filesize: null, formatNote: null },
      ],
    }
  }

  const { ytdlp, ffmpeg } = await tools()
  if (!ytdlp.ok) throw new Error(ytdlp.detail ?? 'yt-dlp is not available')
  const args = ['-J', '--no-playlist', '--no-warnings', '--skip-download', '--no-colors']
  if (ffmpeg.ok) args.push('--ffmpeg-location', ffmpeg.path)
  args.push(rawUrl.trim())

  const run = spawnSync(ytdlp.path, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 128 * 1024 * 1024 })
  if (run.status !== 0) {
    const detail = (run.stderr ?? '').toString().trim().split('\n').filter(Boolean).slice(-3).join('\n')
    throw new Error(detail || `yt-dlp exited with ${run.status}`)
  }
  let info: any
  try {
    info = JSON.parse(run.stdout ?? '{}')
  } catch {
    throw new Error('yt-dlp did not return JSON')
  }
  if (info._type === 'playlist' && Array.isArray(info.entries) && info.entries.length) info = info.entries[0]

  // one format per (height, kind), the best one
  const best = new Map<string, any>()
  for (const format of (info.formats ?? []) as any[]) {
    if (!format || !format.url) continue
    const kind = classifyFormat(format)
    const key = kind === 'audio' ? 'audio' : `${heightOf(format) ?? 0}|${kind}`
    const score = Number(format.tbr ?? format.abr ?? 0)
    const current = best.get(key)
    if (!current || Number(current.tbr ?? current.abr ?? 0) < score) best.set(key, format)
  }

  const formats = [...best.values()]
    .map((format) => ({
      id: String(format.format_id),
      kind: classifyFormat(format),
      ext: format.ext ?? '',
      height: heightOf(format),
      width: format.width ?? null,
      fps: format.fps ?? null,
      abr: format.abr ?? null,
      filesize: format.filesize ?? format.filesize_approx ?? null,
      formatNote: format.format_note ?? null,
    }))
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.abr ?? 0) - (a.abr ?? 0))

  return {
    kind: 'web',
    url: rawUrl.trim(),
    title: info.title ?? '',
    uploader: info.uploader ?? info.channel ?? info.uploader_id ?? '',
    duration: info.duration ?? null,
    thumbnail: info.thumbnail ?? null,
    extractor: info.extractor_key ?? info.extractor ?? '',
    formats,
  }
}

// ---------------------------------------------------------------- HTTP

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function fail(code: string, detail: string, status = 400) {
  return json({ error: { code, detail } }, status)
}

async function readJson(request: Request): Promise<any> {
  try {
    return await request.json()
  } catch {
    return {}
  }
}

async function fileResponse(path: string, name: string): Promise<Response> {
  const info = await stat(path)
  const handle = await open(path, 'r')
  let position = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const size = Math.min(1024 * 1024, info.size - position)
      if (size <= 0) {
        await handle.close().catch(() => {})
        controller.close()
        return
      }
      const buffer = Buffer.allocUnsafe(size)
      const { bytesRead } = await handle.read(buffer, 0, size, position)
      if (!bytesRead) {
        await handle.close().catch(() => {})
        controller.close()
        return
      }
      position += bytesRead
      controller.enqueue(new Uint8Array(buffer.subarray(0, bytesRead)))
    },
    async cancel() {
      await handle.close().catch(() => {})
    },
  })
  return new Response(stream, {
    headers: {
      'content-type': mimeOf(name),
      'content-length': String(info.size),
      'cache-control': 'no-store',
    },
  })
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method

  if (path === '/api/health') {
    const { ytdlp, ffmpeg } = await tools()
    return json({
      app: 'ytdlp',
      platform: PLATFORM,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
      ytdlp: { ok: ytdlp.ok, version: ytdlp.version, source: ytdlp.source, detail: ytdlp.detail },
      ffmpeg: { ok: ffmpeg.ok, version: ffmpeg.version, source: ffmpeg.source, detail: ffmpeg.detail },
    })
  }

  if (path === '/api/samples') {
    const items = []
    for (const entry of await samples()) {
      const info = await stat(join(SAMPLES, entry.file)).catch(() => null)
      items.push({
        ...entry,
        size: info?.size ?? 0,
        url: `http://acde.local/api/samples/${entry.file}/file`,
        stream: `/api/samples/${entry.file}/file`,
      })
    }
    return json({ items })
  }

  const sampleFile = /^\/api\/samples\/([A-Za-z0-9._-]+)\/file$/.exec(path)
  if (sampleFile && method === 'GET') {
    const sample = await sampleByFile(sampleFile[1])
    return sample ? fileResponse(sample.path, sample.file) : fail('not_found', 'no such sample', 404)
  }

  const samplePoster = /^\/api\/samples\/([A-Za-z0-9._-]+)\/poster$/.exec(path)
  if (samplePoster && method === 'GET') {
    const sample = await sampleByFile(samplePoster[1])
    if (!sample) return fail('not_found', 'no such sample', 404)
    const poster = join(SAMPLES, `${sample.file.replace(/\.[^.]+$/, '')}.jpg`)
    return existsSync(poster) ? fileResponse(poster, 'poster.jpg') : fail('not_found', 'no poster', 404)
  }

  if (path === '/api/probe' && method === 'POST') {
    const body = await readJson(request)
    const target = String(body.url ?? '').trim()
    if (!target) return fail('bad_url', 'empty url')
    if (!/^(https?:\/\/|www\.)\S+$/i.test(target) && !target.startsWith('/api/samples/')) return fail('bad_url', 'not a http(s) URL')
    try {
      return json(await probe(target))
    } catch (error) {
      return fail('probe_failed', String((error as Error).message ?? error), 422)
    }
  }

  if (path === '/api/download' && method === 'POST') {
    const body = await readJson(request)
    const target = String(body.url ?? '').trim()
    if (!target) return fail('bad_url', 'empty url')
    const job: Job = {
      id: randomUUID(),
      url: target,
      kind: body.kind === 'audio' ? 'audio' : 'video',
      formatLabel: String(body.formatLabel ?? ''),
      title: String(body.title ?? ''),
      state: 'queued',
      stage: 'queued',
      percent: 0,
      downloaded: 0,
      total: null,
      speed: null,
      eta: null,
      file: null,
      name: null,
      size: null,
      mime: null,
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      child: null,
      clients: new Set(),
      timers: new Map(),
      log: [],
    }
    jobs.set(job.id, job)
    const sample = await sampleFromUrl(target)
    if (sample) void startSample(job, sample)
    else void startYtdlp(job, body)
    return json(publicJob(job), 202)
  }

  const jobPath = /^\/api\/jobs\/([0-9a-fA-F-]{36})(\/[a-z]+)?$/.exec(path)
  if (jobPath) {
    const job = jobs.get(jobPath[1])
    if (!job) return fail('not_found', 'no such job', 404)
    const action = jobPath[2] ?? ''

    if (!action && method === 'GET') return json(publicJob(job))

    if (action === '/events' && method === 'GET') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (job.state === 'done' || job.state === 'error' || job.state === 'cancelled') {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(publicJob(job))}\n\n`))
            controller.close()
            return
          }
          job.clients.add(controller)
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(publicJob(job))}\n\n`))
          const timer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(': keep-alive\n\n'))
            } catch {
              clearInterval(timer)
            }
          }, 15000)
          job.timers.set(controller, timer)
        },
        cancel() {
          for (const client of job.clients) {
            const timer = job.timers.get(client)
            if (timer) clearInterval(timer)
          }
          job.clients.clear()
        },
      })
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      })
    }

    if (action === '/file' && method === 'GET') {
      if (!job.file || !existsSync(job.file)) return fail('not_ready', 'the file is not ready', 409)
      return fileResponse(job.file, job.name ?? 'download')
    }

    if (action === '/cancel' && method === 'POST') {
      job.state = 'cancelled'
      job.child?.kill()
      finish(job, 'cancelled')
      return json(publicJob(job))
    }

    if (action === '/release' && method === 'POST') {
      await rm(join(JOBS, job.id), { recursive: true, force: true }).catch(() => {})
      jobs.delete(job.id)
      return json({ ok: true })
    }
  }

  if (path === '/api/open' && method === 'POST') {
    const body = await readJson(request)
    const name = String(body.name ?? '').trim()
    if (!name || /[\\/]/.test(name) || name === '.' || name === '..') return fail('bad_name', 'not a file name')
    const file = findInPlaces(name)
    if (!file) return fail('not_found', `no ${name} in the Downloads folder`, 404)
    const opener = process.platform === 'win32' ? 'cmd.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file]
    const child = spawn(opener, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return json({ opened: true, platform: opener, path: file })
  }

  return fail('not_found', `no route ${method} ${path}`, 404)
}

/** The places an app may write to; the file is looked up in the first one that holds it. */
function placeDirectories(): string[] {
  const home = homedir()
  const list = [
    process.env.XDG_DOWNLOAD_DIR,
    join(home, 'Downloads'),
    join(home, '下载'),
    join(home, '.local', 'share', 'acdev', 'places', 'downloads'),
  ].filter((item): item is string => Boolean(item))
  return [...new Set(list)]
}

function findInPlaces(name: string): string | null {
  for (const directory of placeDirectories()) {
    const candidate = join(directory, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

// A session starts with an empty job directory: what the page saved lives in its own folders.
await rm(JOBS, { recursive: true, force: true }).catch(() => {})
await mkdir(JOBS, { recursive: true })
setInterval(() => {
  const now = Date.now()
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > 60 * 60 * 1000) {
      jobs.delete(id)
      void rm(join(JOBS, id), { recursive: true, force: true }).catch(() => {})
    }
  }
}, 10 * 60 * 1000).unref?.()

export default { fetch: handle }
