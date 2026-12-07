// End-to-end tests for the four core features of the yt-dlp app.
//
// Every test gets its own temporary HOME, so the downloads folder and the app's storage start
// empty and the tests never see each other's files. The videos are the ones shipped in
// `samples/`, which the backend answers on its own: no network is needed, and a run is a few
// seconds long.
//
// `bun run test` runs them one file at a time (`--workers 1`): every session copies the 116 MB
// of bundled programs and then starts two probes, and several sessions at once made the start
// crawl on the Windows machine here.
//
// On Windows the bundled Linux programs cannot run, so the backend falls back to `PATH`: put a
// `yt-dlp.exe` (and an ffmpeg) there, as `dev-tools/win32-x64/` does for `acdev dev`.
//
// The interface starts in the system's language, and this suite matches both: every label below
// is the Chinese one or its English counterpart. Pinning the language instead would need the
// app to remember it, and a test session keeps its storage in memory only, so the switch does
// not survive the page reload the app does for it.

import { expect, test, type AppWindow } from 'acdev/test'

const CLIP = '测试图案与提示音（12 秒）'
const OPTIONS = { timeout: 150_000 }

const L = {
  tabTests: /测试视频|Test clips/,
  tabHistory: /下载历史|Downloads/,
  start: /开始下载|Start download/,
  done: /^完成$|^done$/,
  audioMode: /只有音频（MP3）|Audio only \(MP3\)/,
  audioNote: /用 ffmpeg 转成 MP3|converts it to MP3/,
  progressive: /MP4 360p 视频\+音频|MP4 360p video \+ audio/,
  best: /自动合并成 MP4|merged into MP4/,
  confirmDelete: /确认删除|Delete it/,
  emptyHistory: /还没有下载过文件|Nothing downloaded yet/,
  badUrl: /这不是一个 http\/https 网址|not an http\/https address/,
  probe: /^解析$|^Read$/,
  urlLabel: /视频网址|Video link/,
  oneFile: /1 个文件|1 files/,
  sampleSource: /应用自带测试视频|a test clip inside the app/,
  remove: (name: string) => new RegExp(`删除 ${name}|Delete ${name}`),
  open: (name: string) => new RegExp(`打开 ${name}|Open ${name}`),
}

/** Pick the bundled test clip; that button fills the field and starts the probe itself. */
async function parseSample(app: AppWindow): Promise<void> {
  await app.getByRole('tab', { name: L.tabTests }).click()
  // Both clips wear the same label, so the name has to carry the clip's own title.
  const use = app.getByRole('button', { name: new RegExp(`(用这个地址|Use this address) ${CLIP}`) })
  await expect(use).toBeVisible({ timeout: 60_000 })
  await use.click()
  await expect(app.getByRole('heading', { name: CLIP })).toBeVisible({ timeout: 60_000 })
}

/** The history lives in its own tab, and a hidden tab is not in the tree at all. */
async function showHistory(app: AppWindow): Promise<void> {
  await app.getByRole('tab', { name: L.tabHistory }).click()
  await expect(app.getByRole('tab', { name: L.tabHistory })).toHaveAttribute('aria-selected', 'true')
}

test('解析自带测试视频后列出标题和可选格式', OPTIONS, async ({ app }) => {
  await parseSample(app!)

  // The title, its length, and where the address came from.
  await expect(app!.getByText('0:12')).toBeVisible()
  await expect(app!.getByText(L.sampleSource)).toBeVisible()

  // Two rows: the automatic best-quality choice, checked to begin with, and the one format
  // the clip has.
  await expect(app!.getByRole('radio', { name: L.best })).toBeChecked()
  await expect(app!.getByRole('radio', { name: L.progressive })).toBeVisible()
  await expect(app!.getByRole('button', { name: L.start })).toBeVisible()
})

test('选一个格式下载，进度走到完成，文件出现在历史里', OPTIONS, async ({ app, acde }) => {
  await parseSample(app!)

  // Click the row's text: the radio sits under a styled cell, and a table row is not a
  // clickable box in this renderer. The cell click reaches the row's own handler.
  await app!.getByRole('cell', { name: 'MP4 360p' }).first().click()
  await expect(app!.getByRole('radio', { name: L.progressive })).toBeChecked()
  await app!.getByRole('button', { name: L.start }).click()

  // The progress card names the file when it is done, and the history lists it.
  await expect(app!.getByRole('heading', { name: L.done })).toBeVisible({ timeout: 60_000 })
  await showHistory(app!)
  await expect(app!.getByRole('listitem').filter({ hasText: 'test-pattern.mp4' })).toHaveCount(1)
  await expect(app!.getByText(L.oneFile)).toBeVisible()

  // The same file, as the assistant sees it through the app's action.
  const answer = await acde.action('ytdlp', 'list_downloads', { limit: 5 })
  expect(answer).toMatchObject({ ok: true })
  expect(JSON.stringify(answer)).toContain('test-pattern.mp4')
})

test('只下载音频，存成 MP3', OPTIONS, async ({ app, acde }) => {
  await parseSample(app!)
  await app!.getByText(L.audioMode).click()
  await expect(app!.getByRole('radio', { name: L.audioMode })).toBeChecked()
  await expect(app!.getByText(L.audioNote)).toBeVisible()
  await app!.getByRole('button', { name: L.start }).click()

  await expect(app!.getByRole('heading', { name: L.done })).toBeVisible({ timeout: 60_000 })
  await showHistory(app!)
  const entry = app!.getByRole('listitem').filter({ hasText: 'test-pattern.mp3' })
  await expect(entry).toHaveCount(1)
  // The entry is an MP3, and it offers to open the file.
  await expect(entry.getByText('MP3')).toBeVisible()
  await expect(entry.getByRole('button', { name: L.open('test-pattern.mp3') })).toBeEnabled()

  const answer = await acde.action('ytdlp', 'list_downloads', { limit: 5 })
  expect(answer).toMatchObject({ ok: true })
  expect(JSON.stringify(answer)).toContain('test-pattern.mp3')
})

test('删除要按两次，第一下只是问一句', OPTIONS, async ({ app }) => {
  await parseSample(app!)
  await app!.getByRole('button', { name: L.start }).click()
  await expect(app!.getByRole('heading', { name: L.done })).toBeVisible({ timeout: 60_000 })
  await showHistory(app!)

  const entry = app!.getByRole('listitem').filter({ hasText: 'test-pattern.mp4' })
  await entry.getByRole('button', { name: L.remove('test-pattern.mp4') }).click()

  // Nothing is gone yet: the button turns into a question.
  await expect(entry.getByRole('button', { name: L.confirmDelete })).toBeVisible()
  await expect(entry).toHaveCount(1)

  await entry.getByRole('button', { name: L.confirmDelete }).click()
  await expect(app!.getByRole('listitem')).toHaveCount(0)
  await expect(app!.getByText(L.emptyHistory)).toBeVisible()
})

test('不是网址时给一句人话，不调用 yt-dlp', OPTIONS, async ({ app }) => {
  // No tab switch and no network: the page refuses the input itself.
  await app!.getByRole('textbox', { name: L.urlLabel }).fill('随便写点东西')
  await app!.getByRole('button', { name: L.probe }).click()
  await expect(app!.getByText(L.badUrl)).toBeVisible()
  await expect(app!.getByRole('heading', { name: CLIP })).toHaveCount(0)
})
