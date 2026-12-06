// Files on this machine: a finished download is streamed from the backend and written into the
// app's own folder with `acde:fs`; opening it hands a root and a path to the system.

import { fs } from 'acde:fs'
import { open } from 'acde:open'

const CHUNK = 8 * 1024 * 1024

function merge(parts, size) {
  const body = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    body.set(part, at)
    at += part.length
  }
  return body
}

/** Downloads land in the shared Downloads folder when this machine has one. */
export async function writableRoot() {
  const roots = await fs.roots().catch(() => [])
  const downloads = roots.find((root) => root.id === 'downloads' && root.mode === 'writable' && root.exists !== false)
  if (downloads) return 'downloads'
  return 'private'
}

async function freeName(root, name) {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let candidate = name
  for (let round = 2; round < 500; round += 1) {
    try {
      await fs.stat(root, candidate)
    } catch (error) {
      if (error?.code === 'ENOENT') return candidate
      throw error
    }
    candidate = `${stem} (${round})${ext}`
  }
  return `${stem} ${Date.now()}${ext}`
}

/** Stream job `<jobId>/file` into `root`, and report how far it got. */
export async function saveJobFile(job, onProgress) {
  const response = await fetch(`/api/jobs/${job.id}/file`)
  if (!response.ok) {
    let detail = `${response.status}`
    try {
      detail = (await response.json())?.error?.detail ?? detail
    } catch {}
    const error = new Error(detail)
    error.code = 'not_ready'
    throw error
  }

  const root = await writableRoot()
  const name = await freeName(root, job.name || 'download')
  const writer = await fs.openWrite(root, name, { mkdirs: true, create: 'always' })

  let offset = 0
  try {
    const reader = response.body.getReader()
    let parts = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.length) continue
      parts.push(value)
      size += value.length
      if (size >= CHUNK) {
        const chunk = merge(parts, size)
        await fs.writeChunk(writer.id, offset, chunk)
        offset += chunk.length
        parts = []
        size = 0
        onProgress?.(offset)
      }
    }
    if (size) {
      const chunk = merge(parts, size)
      await fs.writeChunk(writer.id, offset, chunk)
      offset += chunk.length
      onProgress?.(offset)
    }
    const entry = await fs.commitWrite(writer.id)
    return { root, path: name, size: entry.size, createdAt: Date.now() }
  } catch (error) {
    await fs.abortWrite(writer.id).catch(() => {})
    throw error
  }
}

/**
 * Hands the file to its default program. The system request is the normal way; a dev session
 * answers it with 501, so the backend opens the file with the system's own launcher instead.
 */
export async function openSaved(entry) {
  try {
    return await open({ kind: 'open-file', root: entry.root, path: entry.path })
  } catch (error) {
    if (error?.status !== 501) throw error
    const name = entry.path.split('/').pop()
    const response = await fetch('/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    if (!response.ok) throw error
    return response.json()
  }
}

export async function deleteSaved(entry) {
  return fs.delete(entry.root, entry.path)
}

export async function exists(entry) {
  try {
    await fs.stat(entry.root, entry.path)
    return true
  } catch {
    return false
  }
}
