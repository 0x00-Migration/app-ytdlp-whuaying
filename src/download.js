// One download, start to finish: ask the backend for a job, follow it, and write the result into
// the app's folder. The page and the app's actions both go through here.

import { cancelJob, releaseJob, startDownload, watchJob } from './backend.js'
import { saveJobFile } from './store.js'

export async function runDownload(options, hooks = {}) {
  const job = await startDownload(options)
  hooks.onJob?.(job)

  return new Promise((resolve, reject) => {
    let settled = false
    const watcher = watchJob(job.id, async (state) => {
      if (settled) return
      hooks.onProgress?.(state)
      if (state.state === 'done') {
        settled = true
        watcher.close()
        try {
          const saved = await saveJobFile(state, (written) => hooks.onSaving?.(written, state))
          await releaseJob(state.id)
          resolve({ ...saved, job: state })
        } catch (error) {
          reject(error)
        }
        return
      }
      if (state.state === 'error') {
        settled = true
        watcher.close()
        const error = new Error(state.error?.detail ?? 'the download failed')
        error.code = state.error?.code ?? 'download_failed'
        reject(error)
        return
      }
      if (state.state === 'cancelled') {
        settled = true
        watcher.close()
        const error = new Error('cancelled')
        error.code = 'cancelled'
        reject(error)
      }
    })
    hooks.onJobReady?.((current) => {
      if (settled) return
      settled = true
      watcher.close()
      cancelJob(current).catch(() => {})
      const error = new Error('cancelled')
      error.code = 'cancelled'
      reject(error)
    })
  })
}
