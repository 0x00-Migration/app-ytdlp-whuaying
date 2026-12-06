#!/usr/bin/env node
// Fetches the programs this app ships with, for one platform, into vendor/<platform>/.
//
//   node scripts/fetch-vendor.mjs                 # this machine's platform
//   node scripts/fetch-vendor.mjs --platform linux-x64
//   node scripts/fetch-vendor.mjs --force         # download again
//
// yt-dlp comes from its GitHub releases (the standalone build, Python interpreter included).
// ffmpeg comes from johnvansickle.com on Linux and gyan.dev on Windows; on macOS the system
// ffmpeg is used instead, so nothing is fetched there.
//
// vendor/linux-x64/ is committed: Dopame OS runs the package with it, and `acdev build` has to
// find it before it can build. Other platforms are fetched on demand and stay out of git.

import { createHash } from 'node:crypto'
import {
  chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const YTDLP_REPO = 'yt-dlp/yt-dlp'
const YTDLP_TAG = '2026.12.06'

const FFMPEG_LINUX = 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz'
const FFMPEG_WIN = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'

const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? fallback : args[at + 1]
}

const host = `${process.platform}-${process.arch}`
const platform = option('platform', host)
const force = flag('force')

const ytdlpAsset = {
  'linux-x64': 'yt-dlp_linux',
  'linux-arm64': 'yt-dlp_linux_aarch64',
  'linux-arm': 'yt-dlp_linux_armv7l.zip',
  'win32-x64': 'yt-dlp.exe',
  'win32-arm64': 'yt-dlp_arm64.exe',
  'darwin-x64': 'yt-dlp_macos',
  'darwin-arm64': 'yt-dlp_macos',
}[platform]

if (!ytdlpAsset) {
  console.error(`unknown platform ${platform} (linux-x64, linux-arm64, win32-x64, darwin-arm64, ...)`)
  process.exit(1)
}

const outDir = join(ROOT, 'vendor', platform)
mkdirSync(outDir, { recursive: true })

const log = (...parts) => console.log('vendor:', ...parts)

async function sha256(file) {
  const hash = createHash('sha256')
  const handle = await open(file, 'r')
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024)
  let position = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) break
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  await handle.close()
  return hash.digest('hex')
}

async function download(url, file, headers = {}) {
  log(`downloading ${url}`)
  const res = await fetch(url, { headers: { 'user-agent': 'acdev-migration-ytdlp', ...headers }, redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  const sink = createWriteStream(file)
  let written = 0
  let lastReport = 0
  for await (const chunk of res.body) {
    written += chunk.length
    if (!sink.write(chunk)) await new Promise((resolve) => sink.once('drain', resolve))
    if (total && Date.now() - lastReport > 2000) {
      lastReport = Date.now()
      log(`  ${(written / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`)
    }
  }
  await new Promise((resolve, reject) => sink.end((error) => (error ? reject(error) : resolve())))
  log(`  ${file} (${(written / 1048576).toFixed(1)} MB)`)
  return written
}

async function fetchYtdlp() {
  const target = join(outDir, platform.startsWith('win32') ? 'yt-dlp.exe' : 'yt-dlp')
  if (existsSync(target) && !force) {
    log(`yt-dlp ${platform}: already there`)
    return
  }
  const release = await (await fetch(`https://api.github.com/repos/${YTDLP_REPO}/releases/tags/${YTDLP_TAG}`, {
    headers: { 'user-agent': 'acdev-migration-ytdlp', accept: 'application/vnd.github+json' },
  })).json()
  if (release.message) throw new Error(`GitHub: ${release.message}`)
  const asset = (release.assets ?? []).find((item) => item.name === ytdlpAsset)
  if (!asset) throw new Error(`release ${YTDLP_TAG} has no asset ${ytdlpAsset}`)
  const sums = (release.assets ?? []).find((item) => item.name === 'SHA2-256SUMS')
  const scratch = join(tmpdir(), `ytdlp-${process.pid}-${Date.now()}`)
  mkdirSync(scratch, { recursive: true })
  const raw = join(scratch, ytdlpAsset)
  await download(asset.url, raw, { accept: 'application/octet-stream' })
  if (ytdlpAsset.endsWith('.zip')) {
    unpack(raw, scratch)
    const inner = join(scratch, ytdlpAsset.replace(/\.zip$/, ''))
    renameSync(inner, target)
  } else {
    renameSync(raw, target)
  }
  rmSync(scratch, { recursive: true, force: true })
  const digest = await sha256(target)
  if (sums) {
    const text = await (await fetch(sums.url, { headers: { 'user-agent': 'acdev-migration-ytdlp', accept: 'application/octet-stream' } })).text()
    const line = text.split('\n').find((item) => item.trim().endsWith(ytdlpAsset))
    if (line && !line.includes(digest)) throw new Error(`SHA-256 mismatch for ${ytdlpAsset}`)
    log(`  sha256 ${digest} matches SHA2-256SUMS`)
  }
  chmodSync(target, 0o755)
}

function unpack(archive, into) {
  const tar = spawnSync('tar', ['-xf', archive, '-C', into], { stdio: 'pipe', encoding: 'utf8' })
  if (tar.status === 0) return
  // Windows' tar has no xz filter without the xz program installed; Python's tarfile reads xz itself.
  if (!archive.endsWith('.xz')) throw new Error(`tar could not unpack ${archive}: ${tar.stderr?.trim()}`)
  const script = [
    'import sys, tarfile',
    'tarfile.open(sys.argv[1], "r:xz").extractall(sys.argv[2])',
  ].join('\n')
  for (const python of ['python3', 'python', 'py']) {
    const run = spawnSync(python, ['-c', script, archive, into], { stdio: 'pipe', encoding: 'utf8' })
    if (run.status === 0) return
  }
  throw new Error(`neither tar nor Python could unpack ${archive}: ${tar.stderr?.trim()}`)
}

async function fetchFfmpeg() {
  const name = platform.startsWith('win32') ? 'ffmpeg.exe' : 'ffmpeg'
  const target = join(outDir, name)
  if (force === 'skip' || flag('no-ffmpeg')) {
    log(`ffmpeg ${platform}: skipped (--no-ffmpeg), the one on PATH is used`)
    return
  }
  if (existsSync(target) && !force) {
    log(`ffmpeg ${platform}: already there`)
    return
  }
  if (platform.startsWith('darwin')) {
    log('ffmpeg darwin: not fetched, the system ffmpeg is used (brew install ffmpeg)')
    return
  }
  const url = platform.startsWith('win32') ? FFMPEG_WIN : FFMPEG_LINUX
  const scratch = join(tmpdir(), `ffmpeg-${process.pid}-${Date.now()}`)
  mkdirSync(scratch, { recursive: true })
  const archive = join(scratch, platform.startsWith('win32') ? 'ffmpeg.zip' : 'ffmpeg.tar.xz')
  await download(url, archive)
  unpack(archive, scratch)
  const found = findFile(scratch, platform.startsWith('win32') ? 'ffmpeg.exe' : 'ffmpeg')
  if (!found) throw new Error(`no ${name} inside ${archive}`)
  renameSync(found, target)
  rmSync(scratch, { recursive: true, force: true })
  chmodSync(target, 0o755)
  log(`  sha256 ${await sha256(target)}`)
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFile(path, name)
      if (found) return found
    } else if (entry.name === name) {
      return path
    }
  }
  return null
}

await fetchYtdlp()
await fetchFfmpeg()

const manifestPath = join(ROOT, 'vendor', 'manifest.json')
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {}
manifest[platform] = {
  'yt-dlp': YTDLP_TAG,
  ffmpeg: platform.startsWith('darwin') ? 'system' : platform.startsWith('win32') ? 'gyan.dev release-essentials' : 'johnvansickle.com release-amd64-static',
  bytes: Object.fromEntries(
    readdirSync(outDir).map((file) => [file, statSync(join(outDir, file)).size]),
  ),
}
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
log(`wrote vendor/manifest.json for ${platform}`)
