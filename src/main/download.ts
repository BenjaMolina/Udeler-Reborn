import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import * as crypto from 'crypto'
import { app, BrowserWindow, net } from 'electron'
import * as fs from 'fs'
import * as http from 'http'
import type { ClientRequest, IncomingMessage } from 'http'
import * as https from 'https'
import * as path from 'path'
import { z } from 'zod'
import { AppSettings, DownloadRequest } from '../preload/types/ipc-types'
import { addReclaimedBytes, checkBlobExists, insertBlob, recordLectureLink } from './database/db'
import { store } from './database/store'
import {
  buildDrmInvocation,
  classifyDrmFailure,
  cleanupDir,
  findProducedFile,
  isRetryableDrmFailure,
  moveProducedFile,
  parseProgressLine,
  type DrmSidecarConfig
} from './drm-sidecar'
import {
  computeLectureRetryDelayMs,
  getMaxLectureFetchAttempts,
  resolveChapterDir,
  sanitizeName
} from './download-paths'
import { ThrottleStream } from './network/throttle'
import { encryptAndWriteFileSync, getVaultKey, VaultEncryptStream } from './security/vault'
import { getHeaders } from './udemy'

const activeStreams = new Map<
  number,
  { req: ClientRequest; file: fs.WriteStream; filePath: string }
>()
const canceledDownloads = new Set<number>()
const activeSidecars = new Map<number, ChildProcess>()
const REQUEST_TIMEOUT_MS = 30_000
// Built from a string so ESLint's no-control-regex rule does not flag the ESC.
const ANSI_ESCAPE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g')

function electronNetRequest(
  targetUrl: string,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = net.request({
      method: 'GET',
      url: targetUrl,
      useSessionCookies: true
    })

    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    const timer = setTimeout(() => {
      try {
        req.abort()
      } catch {
        // Ignore abort errors on already-closed requests
      }
      finishError(new Error(`Request timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    for (const [key, value] of Object.entries(headers)) {
      if (value) {
        req.setHeader(key, value)
      }
    }

    req.on('response', (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      response.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({
          statusCode: response.statusCode,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
      response.on('error', (err) => {
        finishError(err instanceof Error ? err : new Error(String(err)))
      })
    })

    req.on('error', (err) => {
      finishError(err instanceof Error ? err : new Error(String(err)))
    })
    req.on('abort', () => {
      finishError(new Error('Request aborted'))
    })

    req.end()
  })
}

const DownloadUrlSchema = z
  .object({
    file: z.string().optional().nullable(),
    src: z.string().optional().nullable(),
    label: z.string().optional().nullable(),
    type: z.string().optional().nullable()
  })
  .loose()

const CaptionSchema = z
  .object({
    file: z.string().optional().nullable(),
    url: z.string().optional().nullable(),
    locale: z.string().optional().nullable(),
    locale_id: z.string().optional().nullable(),
    video_label: z.string().optional().nullable(),
    title: z.string().optional().nullable()
  })
  .loose()

const UdemyAssetResponseSchema = z
  .object({
    asset: z
      .object({
        body: z.string().optional().nullable(),
        filename: z.string().optional().nullable(),
        external_url: z.string().optional().nullable(),
        download_urls: z
          .object({
            Video: z.array(DownloadUrlSchema).optional().nullable(),
            File: z.array(DownloadUrlSchema).optional().nullable(),
            'E-Book': z.array(DownloadUrlSchema).optional().nullable()
          })
          .loose()
          .optional()
          .nullable(),
        stream_urls: z
          .object({
            Video: z.array(DownloadUrlSchema).optional().nullable(),
            File: z.array(DownloadUrlSchema).optional().nullable(),
            'E-Book': z.array(DownloadUrlSchema).optional().nullable()
          })
          .loose()
          .optional()
          .nullable(),
        media_sources: z.array(DownloadUrlSchema).optional().nullable(),
        captions: z.array(CaptionSchema).optional().nullable()
      })
      .loose()
      .optional()
      .nullable(),
    supplementary_assets: z
      .array(
        z
          .object({
            filename: z.string().optional().nullable(),
            download_urls: z
              .object({
                File: z.array(DownloadUrlSchema).optional().nullable()
              })
              .loose()
              .optional()
              .nullable()
          })
          .loose()
      )
      .optional()
      .nullable()
  })
  .loose()

type UdemyAssetResponse = z.infer<typeof UdemyAssetResponseSchema>

function requestJson<T>(
  targetUrl: string,
  headers: Record<string, string>,
  redirectCount = 0
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) return reject(new Error('Too many redirects'))
    const urlObj = new URL(targetUrl)
    const client = urlObj.protocol === 'http:' ? http : https
    const req = client.get(
      targetUrl,
      {
        headers,
        agent: false
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          const redirectUrl = new URL(res.headers.location, targetUrl).href
          return requestJson<T>(redirectUrl, headers, redirectCount + 1).then(resolve, reject)
        }
        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          return reject(new Error(`HTTP status: ${res.statusCode}`))
        }
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(data))
          } catch (e) {
            reject(e)
          }
        })
      }
    )
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms`))
    })
    req.on('error', reject)
  })
}

function requestText(
  targetUrl: string,
  headers: Record<string, string> = {},
  redirectCount = 0
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) return reject(new Error('Too many redirects'))
    const urlObj = new URL(targetUrl)
    const client = urlObj.protocol === 'http:' ? http : https
    const req = client.get(
      targetUrl,
      {
        headers,
        agent: false
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          const redirectUrl = new URL(res.headers.location, targetUrl).href
          return requestText(redirectUrl, headers, redirectCount + 1).then(resolve, reject)
        }
        if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
          return reject(new Error(`HTTP status: ${res.statusCode}`))
        }
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => resolve(data))
      }
    )
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms`))
    })
    req.on('error', reject)
  })
}

function downloadExtraFile(url: string, destPath: string): Promise<void> {
  return new Promise((resolve): void => {
    const file = fs.createWriteStream(destPath)
    const requestOptions = { agent: false }

    https
      .get(url, requestOptions, (res): void => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          https
            .get(res.headers.location!, requestOptions, (redirectRes) => {
              redirectRes.pipe(file)
              redirectRes.on('end', (): void => {
                file.close()
                resolve()
              })
            })
            .on('error', (): void => {
              file.close()
              resolve()
            })
        } else {
          res.pipe(file)
          res.on('end', (): void => {
            file.close()
            resolve()
          })
        }
      })
      .on('error', (): void => {
        file.close()
        resolve()
      })
  })
}

async function fetchLectureAsset(
  req: DownloadRequest,
  baseUrl: string,
  headers: Record<string, string>
): Promise<unknown> {
  const primaryUrl = `${baseUrl}/api-2.0/users/me/subscribed-courses/${req.courseId}/lectures/${req.lectureId}/?fields[lecture]=asset,supplementary_assets&fields[asset]=@min,download_urls,stream_urls,media_sources,external_url,body,filename,captions`
  const fallbackLectureUrl = `${baseUrl}/api-2.0/courses/${req.courseId}/lectures/${req.lectureId}/?fields[lecture]=asset,supplementary_assets&fields[asset]=@min,download_urls,stream_urls,media_sources,external_url,body,filename,captions`

  // 1. Try Electron net.request on primary URL (avoids undici ByteString crash while keeping session cookies)
  try {
    const res = await electronNetRequest(primaryUrl, headers)
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return JSON.parse(res.body)
    }
    console.warn(`Primary lecture endpoint returned ${res.statusCode} for lecture ${req.lectureId}`)
    if (res.statusCode === 403 || res.statusCode === 404) {
      // 2. Try fallback lecture URL (supported for subscription and standard courses)
      const fbRes = await electronNetRequest(fallbackLectureUrl, headers)
      if (fbRes.statusCode >= 200 && fbRes.statusCode < 300) {
        return JSON.parse(fbRes.body)
      }
      console.warn(
        `Fallback lecture endpoint returned ${fbRes.statusCode} for lecture ${req.lectureId}`
      )
    }
  } catch (netErr) {
    console.warn(`net.request failed for lecture ${req.lectureId}:`, netErr)
  }

  // 3. Fallback to subscriber-curriculum-items query (covers all enrollment types, including subscription/Personal Plan)
  try {
    const curriculumUrl = `${baseUrl}/api-2.0/courses/${req.courseId}/subscriber-curriculum-items/?curriculum_types=lecture&page_size=200&fields[lecture]=title,object_index,asset,supplementary_assets&fields[asset]=@min,download_urls,stream_urls,media_sources,external_url,body,filename,captions`
    let nextUrl: string | null = curriculumUrl
    while (nextUrl) {
      const curRes = await electronNetRequest(nextUrl, headers)
      if (curRes.statusCode < 200 || curRes.statusCode >= 300) break
      const curData = JSON.parse(curRes.body) as {
        results?: Array<{ id?: number; asset?: unknown; supplementary_assets?: unknown }>
        next?: string | null
      }
      if (Array.isArray(curData.results)) {
        const matching = curData.results.find((item) => item.id === req.lectureId)
        if (matching && matching.asset) {
          return {
            asset: matching.asset,
            supplementary_assets: matching.supplementary_assets || []
          }
        }
      }
      if (typeof curData.next === 'string' && curData.next.trim()) {
        try {
          nextUrl = new URL(curData.next, baseUrl).href
        } catch {
          nextUrl = null
        }
      } else {
        nextUrl = null
      }
    }
  } catch (curErr) {
    console.warn(`Curriculum fallback search failed for lecture ${req.lectureId}:`, curErr)
  }

  // 4. Fallback to Node requestJson in case net.request had network issues
  try {
    return await requestJson<unknown>(primaryUrl, headers)
  } catch {
    return await requestJson<unknown>(fallbackLectureUrl, headers)
  }
}

/** Base dir of the packaged sidecar: env override, then resourcesPath (packaged) or resources/sidecar (dev). */
function resolveBundledSidecarDir(): string {
  const override = process.env.UDELER_SIDECAR_DIR?.trim()
  if (override) return override
  return app.isPackaged
    ? path.join(process.resourcesPath, 'sidecar')
    : path.join(app.getAppPath(), 'resources', 'sidecar')
}

async function downloadDrmLecture(
  req: DownloadRequest,
  targetDir: string,
  cleanLecture: string,
  config: DrmSidecarConfig
): Promise<string> {
  const outDir = path.join(req.downloadPath, '.drm-tmp', String(req.lectureId))
  fs.mkdirSync(outDir, { recursive: true })

  const filename = `${cleanLecture}.mov`
  const effectiveConfig: DrmSidecarConfig =
    (config.launcher ?? 'bundled') === 'bundled' && !config.sidecarDir?.trim()
      ? { ...config, sidecarDir: resolveBundledSidecarDir() }
      : config
  const invocation = buildDrmInvocation({
    courseId: req.courseId,
    lectureId: req.lectureId,
    subdomain: req.subdomain,
    courseUrl: req.courseUrl,
    token: req.token,
    filename,
    outDir,
    videoQuality: req.videoQuality,
    config: effectiveConfig
  })

  let lastIpcTime = 0
  let lastReportedPercent = -1
  const sendProgress = (percentage: number, speed = 0): void => {
    const rounded = Math.max(0, Math.min(100, Math.round(percentage)))
    const now = Date.now()
    const isBoundary = rounded === 0 || rounded === 100
    if (!isBoundary && (rounded === lastReportedPercent || now - lastIpcTime < 250)) {
      return
    }
    lastIpcTime = now
    lastReportedPercent = rounded
    const mainWindow = BrowserWindow.getAllWindows()[0]
    if (mainWindow) {
      mainWindow.webContents.send('download-progress', {
        lectureId: req.lectureId,
        percentage: rounded,
        speed
      })
    }
  }

  return await new Promise<string>((resolve, reject): void => {
    if (canceledDownloads.has(req.lectureId)) {
      cleanupDir(outDir)
      resolve('USER_CANCELED')
      return
    }

    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      windowsHide: true
    })
    activeSidecars.set(req.lectureId, child)
    sendProgress(0)

    let stdoutBuffer = ''
    let stdoutTail = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        const progress = parseProgressLine(line)
        if (progress && typeof progress.percent === 'number') {
          sendProgress(progress.percent)
          continue
        }
        stdoutTail = (stdoutTail + line.replace(ANSI_ESCAPE, '') + '\n').slice(-4000)
      }
    })

    let stderrTail = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4000)
      for (const line of chunk.split(/\r?\n/)) {
        const progress = parseProgressLine(line)
        if (progress && typeof progress.percent === 'number') sendProgress(progress.percent)
      }
    })

    child.on('error', (err: Error): void => {
      activeSidecars.delete(req.lectureId)
      cleanupDir(outDir)
      reject(err)
    })

    child.on('close', (code: number | null): void => {
      activeSidecars.delete(req.lectureId)
      if (canceledDownloads.has(req.lectureId)) {
        cleanupDir(outDir)
        resolve('USER_CANCELED')
        return
      }
      if (code !== 0) {
        cleanupDir(outDir)
        reject(new Error(`DRM sidecar exited with code ${code}. ${stderrTail.trim().slice(-500)}`))
        return
      }
      const produced = findProducedFile(outDir, req.lectureId)
      if (!produced) {
        const combinedOutput = `${stdoutTail}\n${stderrTail}`
        const reason = classifyDrmFailure(combinedOutput, outDir)
        cleanupDir(outDir)
        reject(
          new Error(
            reason
              ? `DRM sidecar: ${reason}`
              : `DRM sidecar finished but produced no output file${stdoutTail.trim() ? `: ${stdoutTail.trim().slice(-500)}` : ''}`
          )
        )
        return
      }
      try {
        const destination = path.join(targetDir, filename)
        moveProducedFile(produced, destination)
        cleanupDir(outDir)
        sendProgress(100)
        resolve(destination)
      } catch (err) {
        cleanupDir(outDir)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

export async function processDownload(req: DownloadRequest): Promise<string> {
  canceledDownloads.delete(req.lectureId)

  const minutes = req.timeEstimation ? ` (${Math.ceil(req.timeEstimation / 60)}m)` : ''
  const cleanCourse = sanitizeName(req.courseTitle)
  const cleanLecture = `${String(req.lectureIndex).padStart(2, '0')} - ${sanitizeName(req.lectureTitle)}${minutes} [ID_${req.lectureId}]`

  const courseDir = path.join(req.downloadPath, cleanCourse)
  const targetDir = resolveChapterDir(courseDir, req.chapterTitle, req.chapterIndex)

  const settings = store.get('app_settings') as AppSettings | undefined
  const isVaultMode = settings?.vaultMode ?? false
  const vaultKey = isVaultMode ? getVaultKey() : null

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true })
  }

  const baseUrl = req.subdomain ? `https://${req.subdomain}.udemy.com` : 'https://www.udemy.com'

  if (req.type === 'Quiz') {
    const filePath = path.join(targetDir, `${cleanLecture}.html`)
    const htmlShortcut = `
      <html>
        <head><meta http-equiv="refresh" content="0; url=${baseUrl}/course/${req.courseId}/learn/quiz/${req.lectureId}" /></head>
        <body>Redirecting to Udemy Quiz...</body>
      </html>
    `

    if (isVaultMode && vaultKey) {
      encryptAndWriteFileSync(filePath, htmlShortcut, vaultKey)
    } else {
      fs.writeFileSync(filePath, htmlShortcut)
    }
    return filePath
  }

  const apiHeaders = getHeaders(req.token, baseUrl)

  let rawData: unknown = null
  let attempt = 0
  let maxAttempts = req.autoRetry ? 5 : 1

  while (attempt < maxAttempts) {
    if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'

    try {
      rawData = await fetchLectureAsset(req, baseUrl, apiHeaders)
      if (rawData) break
      throw new Error('Lecture details empty')
    } catch (err: unknown) {
      attempt++
      const errMsg = err instanceof Error ? err.message : String(err)
      maxAttempts = Math.max(maxAttempts, getMaxLectureFetchAttempts(req.autoRetry, errMsg))
      console.warn(
        `Lecture details fetch attempt ${attempt} failed for ${req.lectureId}: ${errMsg}`
      )

      if (attempt >= maxAttempts) {
        throw new Error(`Failed to fetch lecture details after ${maxAttempts} attempts: ${errMsg}`)
      }

      const retryDelayMs = computeLectureRetryDelayMs(attempt, errMsg)
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, retryDelayMs)
      })
    }
  }

  if (!rawData) {
    throw new Error('Failed to fetch lecture details: empty response')
  }

  let data: UdemyAssetResponse

  try {
    data = UdemyAssetResponseSchema.parse(rawData)
  } catch (err) {
    console.error('Zod Parsing Error (Download Asset):', err)
    return 'USER_CANCELED'
  }

  const asset = data.asset

  if (!asset) throw new Error('No asset found for this lecture')
  if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'

  if (!req.skipSubtitles && asset.captions && asset.captions.length > 0) {
    const usedNames = new Set<string>()
    for (const cap of asset.captions) {
      if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'
      try {
        const subtitleUrl = cap.url || cap.file

        let localeName = cap.locale_id || cap.locale || cap.title || 'unknown'
        localeName = localeName.replace(/\.vtt$/i, '').replace(/[<>:"/\\|?*]+/g, '-')
        // Same locale can appear twice (e.g. manual + auto); keep both instead of overwriting
        const baseName = localeName
        for (let n = 2; usedNames.has(localeName.toLowerCase()); n++)
          localeName = `${baseName}_${n}`
        usedNames.add(localeName.toLowerCase())

        if (!subtitleUrl) {
          console.warn(`No URL found for subtitle: ${localeName}`)
          continue
        }

        let capText: string
        try {
          const capRes = await electronNetRequest(subtitleUrl)
          if (capRes.statusCode >= 200 && capRes.statusCode < 300) {
            capText = capRes.body
          } else {
            throw new Error(`Subtitle HTTP status: ${capRes.statusCode}`)
          }
        } catch {
          capText = await requestText(subtitleUrl, {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          })
        }

        if (isVaultMode && vaultKey) {
          encryptAndWriteFileSync(
            path.join(targetDir, `${cleanLecture}_${localeName}.vtt`),
            capText,
            vaultKey
          )
        } else {
          fs.writeFileSync(path.join(targetDir, `${cleanLecture}_${localeName}.vtt`), capText)
        }
      } catch (err) {
        console.warn(`Failed to download subtitle: ${cap.locale || cap.title}`, err)
      }
    }
  }

  if (!req.skipAttachments && data.supplementary_assets && data.supplementary_assets.length > 0) {
    for (const supp of data.supplementary_assets) {
      if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'
      const fileEntry = supp.download_urls?.File?.[0]
      const fileUrl = fileEntry?.file || fileEntry?.src
      if (fileUrl && supp.filename) {
        const safeSuppFilename = sanitizeName(supp.filename)
        await downloadExtraFile(fileUrl, path.join(targetDir, safeSuppFilename))
      }
    }
  }

  if (req.type === 'Article') {
    const filePath = path.join(targetDir, `${cleanLecture}.html`)
    const articleHtml = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8"> <title>${req.lectureTitle}</title>
          <style>
            body { font-family: system-ui, sans-serif; line-height: 1.6; max-width: 800px; margin: 40px auto; padding: 20px; color: #333; }
            @media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } }
            img { max-width: 100%; height: auto; border-radius: 8px; }
            pre { background: #f4f4f4; padding: 15px; border-radius: 8px; overflow-x: auto; }
            @media (prefers-color-scheme: dark) { pre { background: #222; } }
          </style>
        </head>
        <body>
          <h1>${req.lectureTitle}</h1>
          <hr/>
          ${asset.body || '<p>No text content provided.</p>'}
        </body>
        </html>
      `
    if (isVaultMode && vaultKey) {
      encryptAndWriteFileSync(filePath, articleHtml, vaultKey)
    } else {
      fs.writeFileSync(filePath, articleHtml)
    }
    return filePath
  }

  let downloadUrl = ''
  let fileExtension = '.mp4'

  const videoUrls = [
    ...(asset.download_urls?.Video || []),
    ...(asset.stream_urls?.Video || []),
    ...(asset.media_sources || [])
  ].filter((v) => Boolean(v.file || v.src))

  if (videoUrls.length > 0) {
    const sortedVideos = [...videoUrls].sort(
      (a, b) => parseInt(b.label || '0') - parseInt(a.label || '0')
    )

    let selectedVideo: (typeof videoUrls)[0] | undefined
    if (req.videoQuality === 'Highest' || req.videoQuality === 'Auto') {
      selectedVideo = sortedVideos[0]
    } else if (req.videoQuality === 'Lowest') {
      selectedVideo = sortedVideos[sortedVideos.length - 1]
    } else {
      const exactMatch = sortedVideos.find((v) => v.label === req.videoQuality)
      selectedVideo = exactMatch || sortedVideos[0]
    }
    if (selectedVideo) {
      downloadUrl = (selectedVideo.file || selectedVideo.src)!
    }
  } else if (asset.download_urls?.File || asset.download_urls?.['E-Book']) {
    const other = asset.download_urls.File || asset.download_urls['E-Book']
    if (other && other.length > 0) {
      downloadUrl = (other[0].file || other[0].src)!
    }
  } else if (asset.external_url) {
    downloadUrl = asset.external_url
  }

  if (asset.filename) {
    fileExtension = path.extname(asset.filename) || fileExtension
  }

  // DRM lectures expose a Widevine DASH manifest in media_sources instead of a
  // directly downloadable file (same signal the Python engine uses). When the
  // opt-in sidecar is enabled, hand the lecture to the Python engine.
  const drmConfig = store.get('drm_sidecar') as DrmSidecarConfig | undefined
  const isDashDrm =
    asset.media_sources?.some((source) => source.type === 'application/dash+xml') ?? false

  if (drmConfig?.enabled && req.type === 'Video' && (isDashDrm || !downloadUrl)) {
    const maxDrmAttempts = req.autoRetry ? 3 : 1
    let drmAttempt = 0
    while (drmAttempt < maxDrmAttempts) {
      if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'
      try {
        return await downloadDrmLecture(req, targetDir, cleanLecture, drmConfig)
      } catch (err: unknown) {
        drmAttempt++
        const errMsg = err instanceof Error ? err.message : String(err)
        if (
          drmAttempt >= maxDrmAttempts ||
          canceledDownloads.has(req.lectureId) ||
          !isRetryableDrmFailure(errMsg)
        ) {
          throw err
        }
        const retryDelayMs = computeLectureRetryDelayMs(drmAttempt, errMsg)
        console.warn(
          `DRM sidecar attempt ${drmAttempt} failed for ${req.lectureId} (${errMsg}); retrying in ${retryDelayMs}ms...`
        )
        await new Promise<void>((resolve): void => {
          setTimeout(resolve, retryDelayMs)
        })
      }
    }
  }

  if (!downloadUrl)
    throw new Error('No download URL found for this asset. It might be DRM protected.')

  const filePath = path.join(targetDir, `${cleanLecture}${fileExtension}`)
  const blobsDir = path.join(req.downloadPath, '.blobs')

  if (!fs.existsSync(blobsDir)) {
    fs.mkdirSync(blobsDir, { recursive: true })
  }

  if (canceledDownloads.has(req.lectureId)) return 'USER_CANCELED'

  const tempFilePath = path.join(blobsDir, `temp_${req.lectureId}${fileExtension}`)
  let downloadedBytes = 0
  let fileOptions: { flags: 'w' | 'a' } = { flags: 'w' }

  if (fs.existsSync(tempFilePath)) {
    const stats = fs.statSync(tempFilePath)
    if (stats.size > 0) {
      if (isVaultMode && vaultKey && fileExtension === '.mp4') {
        downloadedBytes = 0
        fs.truncateSync(tempFilePath, 0)
        fileOptions = { flags: 'w' }
      } else {
        downloadedBytes = stats.size
        fileOptions = { flags: 'a' }
      }
    }
  } else if (fs.existsSync(filePath)) {
    return filePath
  }

  const hashStream = crypto.createHash('sha256')

  if (downloadedBytes > 0) {
    const existingStream = fs.createReadStream(tempFilePath, { start: 0, end: downloadedBytes - 1 })
    await new Promise<void>((res) => {
      existingStream.on('data', (chunk) => hashStream.update(chunk))
      existingStream.on('end', () => res())
    })
  }

  return new Promise((resolve, reject): void => {
    if (canceledDownloads.has(req.lectureId)) return resolve('USER_CANCELED')

    const requestOptions = {
      agent: false,
      headers: downloadedBytes > 0 ? { Range: `bytes=${downloadedBytes}-` } : {}
    }

    const file = fs.createWriteStream(tempFilePath, fileOptions)

    const attachStreamHandlers = (res: IncomingMessage, totalBytes: number): void => {
      const throttle = new ThrottleStream(req.maxKbps || 0)
      let lastSpeedTime = Date.now()
      let bytesInWindow = 0
      let displaySpeed = 0
      let lastIpcTime = 0
      let hashFinalized = false

      throttle.on('data', (chunk: Buffer): void => {
        if (!hashFinalized) {
          hashStream.update(chunk)
        }
        downloadedBytes += chunk.length
        bytesInWindow += chunk.length

        const now = Date.now()
        if (now - lastSpeedTime >= 1000) {
          displaySpeed = (bytesInWindow / (now - lastSpeedTime)) * 1000
          bytesInWindow = 0
          lastSpeedTime = now
        }

        const isFinished = downloadedBytes === totalBytes
        if (now - lastIpcTime >= 250 || isFinished) {
          const percentage = totalBytes ? Math.round((downloadedBytes / totalBytes) * 100) : 0
          const mainWindow = BrowserWindow.getAllWindows()[0]
          if (mainWindow) {
            mainWindow.webContents.send('download-progress', {
              lectureId: req.lectureId,
              percentage,
              speed: displaySpeed
            })
          }
          lastIpcTime = now
        }
      })

      let encryptor: VaultEncryptStream | null = null

      if (isVaultMode && vaultKey) {
        encryptor = new VaultEncryptStream(vaultKey)
        res.pipe(throttle).pipe(encryptor).pipe(file)
      } else {
        res.pipe(throttle).pipe(file)
      }

      res.on('error', (err: Error): void => {
        hashFinalized = true
        res.unpipe()
        throttle.unpipe()
        if (encryptor) encryptor.unpipe()
        throttle.destroy()
        if (encryptor) encryptor.destroy()
        file.destroy()
        activeStreams.delete(req.lectureId)
        if (err.message === 'USER_PAUSED') resolve('USER_PAUSED')
        else if (err.message === 'USER_CANCELED') resolve('USER_CANCELED')
        else {
          fs.unlink(tempFilePath, (): void => {})
          reject(err)
        }
      })

      file.on('finish', (): void => {
        activeStreams.delete(req.lectureId)

        if (!hashFinalized) {
          hashFinalized = true
          const finalHash = hashStream.digest('hex')
          const blobPath = path.join(blobsDir, finalHash + fileExtension)

          if (checkBlobExists(finalHash) && fs.existsSync(blobPath)) {
            const tempStats = fs.statSync(tempFilePath)
            const existingBlobStats = fs.statSync(blobPath)

            if (existingBlobStats.nlink > 1) {
              addReclaimedBytes(tempStats.size)
            }
            fs.unlinkSync(tempFilePath)
          } else {
            fs.renameSync(tempFilePath, blobPath)
            const blobStats = fs.statSync(blobPath)
            insertBlob(finalHash, blobStats.size, fileExtension)
          }

          if (fs.existsSync(filePath)) {
            try {
              fs.rmSync(filePath, { recursive: true, force: true })
            } catch (rmErr: unknown) {
              console.error('Failed to remove existing destination:', rmErr)
            }
          }

          try {
            fs.linkSync(blobPath, filePath)
          } catch {
            console.warn('Hard link not supported on this volume. Falling back to file copy.')
            fs.copyFileSync(blobPath, filePath)
          }

          recordLectureLink(req.courseId, req.lectureId, finalHash)
          resolve(filePath)
        }
      })
    }

    const requestStream = https
      .get(downloadUrl, requestOptions, (res): void => {
        if (res.statusCode === 200 && downloadedBytes > 0) {
          downloadedBytes = 0
          fs.truncateSync(tempFilePath, 0)
        }
        const totalBytes = parseInt(res.headers['content-length'] || '0', 10) + downloadedBytes

        if (res.statusCode === 301 || res.statusCode === 302) {
          const redirectStream = https
            .get(res.headers.location!, requestOptions, (redirectRes): void => {
              if (redirectRes.statusCode === 200 && downloadedBytes > 0) {
                downloadedBytes = 0
                fs.truncateSync(tempFilePath, 0)
              }
              const redirectTotalBytes =
                parseInt(redirectRes.headers['content-length'] || '0', 10) + downloadedBytes
              attachStreamHandlers(redirectRes, redirectTotalBytes)
            })
            .on('error', (err: Error): void => {
              file.close()
              activeStreams.delete(req.lectureId)
              if (err.message === 'USER_PAUSED') resolve('USER_PAUSED')
              else if (err.message === 'USER_CANCELED') resolve('USER_CANCELED')
              else {
                fs.unlink(tempFilePath, (): void => {})
                reject(err)
              }
            })
          activeStreams.set(req.lectureId, { req: redirectStream, file, filePath: tempFilePath })
        } else {
          attachStreamHandlers(res, totalBytes)
        }
      })
      .on('error', (err: Error): void => {
        file.close()
        activeStreams.delete(req.lectureId)
        if (err.message === 'USER_PAUSED') resolve('USER_PAUSED')
        else if (err.message === 'USER_CANCELED') resolve('USER_CANCELED')
        else {
          fs.unlink(tempFilePath, (): void => {})
          reject(err)
        }
      })

    activeStreams.set(req.lectureId, { req: requestStream, file, filePath: tempFilePath })
  })
}

export function scanExistingDownloads(
  downloadPath: string,
  courseTitle: string
): Record<number, string> {
  const syncMap: Record<number, string> = {}

  const cleanCourse = courseTitle.replace(/[<>:"/\\|?*]+/g, '-').trim()
  const courseFullPath = path.join(downloadPath, cleanCourse)

  if (!fs.existsSync(courseFullPath)) {
    return syncMap
  }

  const chapters = fs.readdirSync(courseFullPath)
  for (const chapter of chapters) {
    const chapterPath = path.join(courseFullPath, chapter)
    if (fs.statSync(chapterPath).isDirectory()) {
      const files = fs.readdirSync(chapterPath)
      for (const file of files) {
        // Regex to look for "[ID_XXXXXX]" right before the file extension
        const match = file.match(/\[ID_(\d+)\]\.[^.]+$/)
        if (match) {
          const id = parseInt(match[1], 10)
          if (!isNaN(id)) {
            syncMap[id] = 'success'
          }
        }
      }
    }
  }

  return syncMap
}

export function cancelDownload(lectureId: number): boolean {
  canceledDownloads.add(lectureId)

  const sidecar = activeSidecars.get(lectureId)
  if (sidecar) {
    try {
      sidecar.kill()
    } catch {
      // Ignore kill errors on an already-closed process
    }
    activeSidecars.delete(lectureId)
    return true
  }

  const active = activeStreams.get(lectureId)
  if (active) {
    active.req.destroy(new Error('USER_CANCELED'))
    active.file.destroy()

    if (fs.existsSync(active.filePath)) {
      fs.unlinkSync(active.filePath)
    }

    activeStreams.delete(lectureId)
    return true
  }
  return false
}

export function pauseDownload(lectureId: number): boolean {
  const active = activeStreams.get(lectureId)
  if (active) {
    active.req.destroy(new Error('USER_PAUSED'))
    active.file.close()
    activeStreams.delete(lectureId)
    return true
  }
  return false
}

export function deleteLectureFile(
  downloadPath: string,
  courseTitle: string,
  lectureId: number
): boolean {
  const cleanCourse = courseTitle.replace(/[<>:"/\\|?*]+/g, '-').trim()
  const courseFullPath = path.join(downloadPath, cleanCourse)

  if (!fs.existsSync(courseFullPath)) return false

  const chapters = fs.readdirSync(courseFullPath)
  for (const chapter of chapters) {
    const chapterPath = path.join(courseFullPath, chapter)
    if (fs.statSync(chapterPath).isDirectory()) {
      const files = fs.readdirSync(chapterPath)
      for (const file of files) {
        const match = file.match(/\[ID_(\d+)\]\.[^.]+$/)
        if (match && parseInt(match[1], 10) === lectureId) {
          fs.unlinkSync(path.join(chapterPath, file))
          return true
        }
      }
    }
  }
  return false
}
