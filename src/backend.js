// The page's side of the backend: same-origin fetch and an EventSource for the progress.

async function failure(response) {
  let body = null
  try {
    body = await response.json()
  } catch {}
  const error = new Error(body?.error?.detail ?? `${response.status} ${response.statusText}`)
  error.code = body?.error?.code ?? 'http_error'
  error.status = response.status
  return error
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  if (!response.ok) throw await failure(response)
  return response.json()
}

export function health() {
  return fetch('/api/health').then((response) => response.json())
}

export function samples() {
  return fetch('/api/samples').then((response) => response.json())
}

export function probeUrl(url) {
  return post('/api/probe', { url })
}

export function startDownload(body) {
  return post('/api/download', body)
}

export function getJob(id) {
  return fetch(`/api/jobs/${id}`).then((response) => (response.ok ? response.json() : null))
}

export function cancelJob(id) {
  return post(`/api/jobs/${id}/cancel`, {})
}

export function releaseJob(id) {
  return post(`/api/jobs/${id}/release`, {}).catch(() => {})
}

/** Follow a job; `onUpdate` gets every state the backend reports. */
export function watchJob(id, onUpdate) {
  const source = new EventSource(`/api/jobs/${id}/events`)
  let closed = false
  source.onmessage = (event) => {
    let state = null
    try {
      state = JSON.parse(event.data)
    } catch {
      return
    }
    try {
      onUpdate(state)
    } catch (error) {
      console.error(error)
    }
  }
  source.onerror = async () => {
    if (closed) return
    closed = true
    source.close()
    const state = await getJob(id).catch(() => null)
    if (state) onUpdate(state)
  }
  return {
    close() {
      closed = true
      source.close()
    },
  }
}
