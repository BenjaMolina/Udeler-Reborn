import * as fs from 'fs'
import * as path from 'path'
import type { DrmSidecarCheckResult, DrmSidecarConfig } from '../preload/types/ipc-types'

export type { DrmSidecarConfig } from '../preload/types/ipc-types'

export const DEFAULT_DRM_CONCURRENT_DOWNLOADS = 8
export const MIN_DRM_CONCURRENT_DOWNLOADS = 1
export const MAX_DRM_CONCURRENT_DOWNLOADS = 30
export const DEFAULT_DRM_QUALITY = 1080
export const MIN_DRM_QUALITY = 1
export const MAX_DRM_QUALITY = 4320

/**
 * Resolve the Settings `videoQuality` string into the numeric `-q` height
 * expected by `udemy-downloader` (1..4320). `Auto`, `Highest`, and empty values
 * cap at 1080p to avoid Widevine L3 license 403 rejections on >1080p tracks.
 */
export function resolveDrmQuality(videoQuality?: string): number {
  const raw = videoQuality?.trim().toLowerCase() ?? ''
  if (!raw || raw === 'auto' || raw === 'highest') return DEFAULT_DRM_QUALITY
  if (raw === 'lowest') return 360
  const match = raw.match(/^(\d+)p?$/)
  if (!match) return DEFAULT_DRM_QUALITY
  const parsed = Number.parseInt(match[1], 10)
  if (!Number.isFinite(parsed)) return DEFAULT_DRM_QUALITY
  if (parsed < MIN_DRM_QUALITY) return MIN_DRM_QUALITY
  if (parsed > MAX_DRM_QUALITY) return MAX_DRM_QUALITY
  return parsed
}

/**
 * Clamp concurrent DASH/HLS fragment downloads to the engine's supported 1..30 range.
 */
export function normalizeConcurrentDownloads(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_DRM_CONCURRENT_DOWNLOADS
  }
  const value = Math.trunc(raw)
  if (value < MIN_DRM_CONCURRENT_DOWNLOADS) return MIN_DRM_CONCURRENT_DOWNLOADS
  if (value > MAX_DRM_CONCURRENT_DOWNLOADS) return MAX_DRM_CONCURRENT_DOWNLOADS
  return value
}

/**
 * Default sidecar configuration. Opt-in (`enabled: false`) so the regular
 * non-DRM download path stays unchanged until the user configures it.
 */
export function buildDefaultDrmConfig(userDataDir: string): DrmSidecarConfig {
  return {
    enabled: false,
    launcher: 'bundled',
    image: 'udemy-downloader-udemy-downloader:latest',
    pythonPath: 'python',
    cwd: userDataDir,
    concurrentDownloads: DEFAULT_DRM_CONCURRENT_DOWNLOADS
  }
}

/**
 * Layout of the packaged engine under a bundled sidecar base dir:
 * `<base>/drm_sidecar/drm_sidecar.exe` plus `<base>/bin/{ffmpeg,ffprobe,aria2c,yt-dlp}`.
 */
export function resolveBundledSidecarPaths(sidecarDir: string): { exe: string; binDir: string } {
  return {
    exe: path.join(sidecarDir, 'drm_sidecar', 'drm_sidecar.exe'),
    binDir: path.join(sidecarDir, 'bin')
  }
}

/**
 * Validate that the configured launcher and config dir are usable. Read-only:
 * inspects the filesystem only, never spawns the engine.
 */
export function validateDrmConfig(config: DrmSidecarConfig): DrmSidecarCheckResult {
  const messages: string[] = []
  const cwd = config.cwd?.trim() ?? ''
  let configDirExists = false
  let keyfileFound = false
  let deviceCount = 0
  let devices: string[] = []

  if (!cwd) {
    messages.push('Set a config folder that contains keyfile.json or devices/.')
  } else if (!fs.existsSync(cwd)) {
    messages.push(`Config folder does not exist: ${cwd}`)
  } else {
    try {
      configDirExists = fs.statSync(cwd).isDirectory()
    } catch {
      configDirExists = false
    }

    if (configDirExists) {
      const keyfile = path.join(cwd, 'keyfile.json')
      try {
        keyfileFound = fs.statSync(keyfile).isFile()
      } catch {
        keyfileFound = false
      }

      const devicesDir = path.join(cwd, 'devices')
      try {
        if (fs.statSync(devicesDir).isDirectory()) {
          devices = fs
            .readdirSync(devicesDir)
            .filter((file) => file.toLowerCase().endsWith('.wvd'))
            .map((file) => file.slice(0, -4))
            .sort()
          deviceCount = devices.length
        }
      } catch {
        devices = []
        deviceCount = 0
      }

      if (!keyfileFound && deviceCount === 0) {
        messages.push('No keyfile.json and no .wvd device found in the config folder.')
      }

      if (config.device?.trim()) {
        const deviceName = normalizeDeviceName(config.device)
        if (!deviceName) {
          messages.push(`Invalid .wvd device name: ${config.device}`)
        } else if (!devices.includes(deviceName)) {
          messages.push(`Device ${deviceName}.wvd not found in ${devicesDir}.`)
        }
      }
    }
  }

  const launcher = config.launcher ?? 'bundled'
  if (launcher === 'docker') {
    if (!config.image?.trim()) messages.push('Docker image is empty.')
  } else if (launcher === 'bundled') {
    if (config.sidecarDir?.trim()) {
      const { exe } = resolveBundledSidecarPaths(config.sidecarDir.trim())
      if (!fs.existsSync(exe)) messages.push(`Bundled sidecar executable not found: ${exe}`)
    }
  } else if (!config.pythonPath?.trim()) {
    messages.push('Python path is empty.')
  }

  if (config.concurrentDownloads !== undefined) {
    const cd = config.concurrentDownloads
    if (
      typeof cd !== 'number' ||
      !Number.isInteger(cd) ||
      cd < MIN_DRM_CONCURRENT_DOWNLOADS ||
      cd > MAX_DRM_CONCURRENT_DOWNLOADS
    ) {
      messages.push(
        `Concurrent fragment downloads must be a whole number between ${MIN_DRM_CONCURRENT_DOWNLOADS} and ${MAX_DRM_CONCURRENT_DOWNLOADS}.`
      )
    }
  }

  return {
    ok: messages.length === 0,
    configDirExists,
    keyfileFound,
    deviceCount,
    devices,
    messages
  }
}

export interface DrmJob {
  courseId: number
  lectureId: number
  subdomain?: string
  /** Alternative to courseId: a ready course URL (e.g. from cached_courses). */
  courseUrl?: string
  token: string
  /** Final file name including extension, e.g. "01 - Intro (10m) [ID_123].mov". */
  filename: string
  /** Temporary output root the engine writes under (Engine creates <root>/<course>/<chapter>/<file>). */
  outDir: string
  /** Preferred quality from app settings (e.g. "Highest", "1080p", "720p"). */
  videoQuality?: string
  config: DrmSidecarConfig
}

export interface SidecarInvocation {
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string | undefined>
}

/** Build the Udemy course URL the engine expects (it also accepts the numeric course id as slug). */
export function buildCourseUrl(courseId: number, subdomain?: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  const portal = subdomain && subdomain.trim() ? subdomain.trim() : 'www'
  return `https://${portal}.udemy.com/course/${courseId}/`
}

function containerName(lectureId: number): string {
  return `udeler-drm-${lectureId}`
}

/** Normalize a configured .wvd name: trim, strip the extension, reject paths. */
export function normalizeDeviceName(raw?: string): string {
  const name = raw?.trim().replace(/\.wvd$/i, '') ?? ''
  if (!name || name === '.' || name === '..' || !/^[A-Za-z0-9._-]+$/.test(name)) return ''
  return name
}

/**
 * Build the exact command/args/env to run the engine for a single lecture.
 * The auth token is passed through the UDEMY_TOKEN environment variable only
 * (never on the command line) so it does not show up in process lists.
 */
export function buildDrmInvocation(job: DrmJob): SidecarInvocation {
  const courseUrl = buildCourseUrl(job.courseId, job.subdomain, job.courseUrl)
  const launcher = job.config.launcher ?? 'bundled'
  const deviceName = normalizeDeviceName(job.config.device)
  if (job.config.device?.trim() && !deviceName) {
    throw new Error(`Invalid DRM device name: ${job.config.device}`)
  }
  const deviceArgs = deviceName ? ['--device', deviceName] : []
  const extraArgs = job.config.extraArgs ?? []
  const hasExplicitCourseId = extraArgs.some(
    (arg) => arg === '--course-id' || arg.startsWith('--course-id=')
  )
  const courseIdArgs =
    !hasExplicitCourseId && Number.isInteger(job.courseId) && job.courseId > 0
      ? ['--course-id', String(job.courseId)]
      : []
  const hasExplicitQuality = extraArgs.some(
    (arg) =>
      arg === '-q' || arg === '--quality' || arg.startsWith('-q=') || arg.startsWith('--quality=')
  )
  const qualityArgs = hasExplicitQuality ? [] : ['-q', String(resolveDrmQuality(job.videoQuality))]
  const hasExplicitConcurrency = extraArgs.some(
    (arg) =>
      arg === '-cd' ||
      arg === '--concurrent-downloads' ||
      arg.startsWith('-cd=') ||
      arg.startsWith('--concurrent-downloads=')
  )
  const concurrencyArgs = hasExplicitConcurrency
    ? []
    : [
        '--concurrent-downloads',
        String(normalizeConcurrentDownloads(job.config.concurrentDownloads))
      ]
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    UDEMY_TOKEN: job.token
  }

  if (launcher === 'bundled') {
    const sidecarDir = job.config.sidecarDir?.trim()
    if (!sidecarDir) throw new Error('Bundled launcher requires a sidecar directory')
    const { exe, binDir } = resolveBundledSidecarPaths(sidecarDir)
    const args = [
      courseUrl,
      '-o',
      job.outDir,
      ...courseIdArgs,
      '--lecture-id',
      String(job.lectureId),
      '--filename',
      job.filename,
      ...qualityArgs,
      ...concurrencyArgs,
      ...deviceArgs,
      ...extraArgs
    ]
    // ffmpeg/ffprobe/aria2c/yt-dlp ship next to the engine; put them first on PATH.
    const env: Record<string, string | undefined> = {
      ...baseEnv,
      PATH: `${binDir}${path.delimiter}${baseEnv.PATH ?? ''}`
    }
    return { command: exe, args, cwd: job.config.cwd, env }
  }

  if (launcher === 'docker') {
    const image = job.config.image || 'udemy-downloader-udemy-downloader:latest'
    // Docker Desktop on Windows accepts forward slashes in volume specs and
    // rejects the backslashes of native paths.
    const mount = (p: string): string => p.replace(/\\/g, '/')
    // The image keeps the engine package in /app. The config dir is the working
    // directory (keyfile.json / devices / logs), so expose the package via
    // PYTHONPATH to keep `python -m udemy_downloader` resolvable.
    const args = [
      'run',
      '--rm',
      '--name',
      containerName(job.lectureId),
      '-e',
      'UDEMY_TOKEN',
      '-e',
      'PYTHONPATH=/app'
    ]
    if (job.config.cwd) {
      args.push('-v', `${mount(job.config.cwd)}:/cfg`, '-w', '/cfg')
    }
    args.push(
      '-v',
      `${mount(job.outDir)}:/out`,
      image,
      courseUrl,
      '-o',
      '/out',
      ...courseIdArgs,
      '--lecture-id',
      String(job.lectureId),
      '--filename',
      job.filename,
      ...qualityArgs,
      ...concurrencyArgs,
      ...deviceArgs,
      ...extraArgs
    )
    return { command: 'docker', args, env: baseEnv }
  }

  const pythonPath = job.config.pythonPath || 'python'
  const args = [
    '-m',
    'udemy_downloader',
    courseUrl,
    '-o',
    job.outDir,
    ...courseIdArgs,
    '--lecture-id',
    String(job.lectureId),
    '--filename',
    job.filename,
    ...qualityArgs,
    ...concurrencyArgs,
    ...deviceArgs,
    ...extraArgs
  ]
  return { command: pythonPath, args, cwd: job.config.cwd, env: baseEnv }
}

export interface SidecarProgress {
  phase?: string
  percent?: number
}

/** Parse a `PROGRESS:{...}` line emitted by the engine (future-proof; ignored if absent). */
export function parseProgressLine(line: string): SidecarProgress | null {
  const idx = line.indexOf('PROGRESS:')
  if (idx === -1) return null
  const raw = line.slice(idx + 'PROGRESS:'.length).trim()
  if (!raw) return null
  try {
    const obj = JSON.parse(raw) as unknown
    if (obj && typeof obj === 'object') return obj as SidecarProgress
    return null
  } catch {
    return null
  }
}

/** Recursively find the produced file whose name ends in `[ID_<lectureId>].<ext>`. */
export function findProducedFile(rootDir: string, lectureId: number): string | null {
  const re = new RegExp(`\\[ID_${lectureId}\\]\\.[^.]+$`)
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && re.test(entry.name)) {
        return full
      }
    }
  }
  return null
}

/** True when the engine left encrypted segments behind (downloaded but could not decrypt). */
export function hasEncryptedRemnants(rootDir: string): boolean {
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name))
      } else if (entry.isFile() && /\.encrypted\./i.test(entry.name)) {
        return true
      }
    }
  }
  return false
}

const TRANSIENT_DOWNLOADER_RE =
  /return code from the downloader was non-0|timed out|timeout|connection reset|econnreset|etimedout|http error (?:429|5\d\d)|unable to download|download failed/i

const NON_RETRYABLE_DRM_RE =
  /user_canceled|no content key|missing content key|no key found and no device|invalid drm device name|bundled launcher requires/i

/**
 * Turn the engine's diagnostic output into an actionable failure reason.
 * The engine exits 0 even when a lecture fails, so inspect downloader/network
 * failures before falling back to checking encrypted remnants on disk.
 */
export function classifyDrmFailure(output: string, outDir: string): string {
  if (/no key found and no device/i.test(output)) {
    return 'no content key for this lecture and no Widevine device configured. Add its KID/key to keyfile.json or provide a .wvd device.'
  }
  if (TRANSIENT_DOWNLOADER_RE.test(output)) {
    return 'the downloader failed while fetching encrypted stream segments (network/downloader error).'
  }
  if (hasEncryptedRemnants(outDir)) {
    return 'the engine downloaded the encrypted stream but could not decrypt it (missing content key).'
  }
  return ''
}

/** True when a DRM sidecar error looks transient (network/downloader drop) and is worth retrying. */
export function isRetryableDrmFailure(message: string): boolean {
  if (!message || NON_RETRYABLE_DRM_RE.test(message)) return false
  return /downloader failed|exited with code|timed out|timeout|econnreset|etimedout|connection reset|network/i.test(
    message
  )
}

/** Move a produced file to its destination, falling back to copy+unlink across volumes. */
export function moveProducedFile(source: string, destination: string): void {
  try {
    fs.renameSync(source, destination)
  } catch {
    fs.copyFileSync(source, destination)
    fs.unlinkSync(source)
  }
}

/** Best-effort recursive cleanup of the temporary output root. */
export function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors
  }
}
