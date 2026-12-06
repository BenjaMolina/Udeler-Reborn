import * as fs from 'fs'
import * as path from 'path'

/**
 * Configuration for the DRM sidecar (Python udemy-downloader engine).
 *
 * Stored under the `drm_sidecar` key in electron-store. Feature is opt-in:
 * when `enabled` is false (or absent) the regular non-DRM download path is used
 * unchanged.
 *
 * Two launchers are supported:
 * - `python`: spawn `python -m udemy_downloader ...` directly. Requires the
 *   engine's runtime deps (pywidevine, ffmpeg, yt-dlp) on the host.
 * - `docker`: spawn `docker run ... <image> ...`. Uses the prebuilt image that
 *   already bundles python + ffmpeg + yt-dlp. `cwd` is mounted at /cfg so the
 *   engine finds `keyfile.json` / `devices/` there.
 */
export interface DrmSidecarConfig {
  enabled: boolean
  launcher?: 'python' | 'docker'
  /** Path to the python executable for the `python` launcher (default: "python"). */
  pythonPath?: string
  /** Docker image for the `docker` launcher. */
  image?: string
  /** Config dir containing keyfile.json / devices/. Used as cwd (python) or mounted at /cfg (docker). */
  cwd?: string
  /** Extra args appended to the python launcher after the standard ones. */
  extraArgs?: string[]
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

/**
 * Build the exact command/args/env to run the engine for a single lecture.
 * The auth token is passed through the UDEMY_TOKEN environment variable only
 * (never on the command line) so it does not show up in process lists.
 */
export function buildDrmInvocation(job: DrmJob): SidecarInvocation {
  const courseUrl = buildCourseUrl(job.courseId, job.subdomain, job.courseUrl)
  const launcher = job.config.launcher ?? 'python'
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    UDEMY_TOKEN: job.token
  }

  if (launcher === 'docker') {
    const image = job.config.image || 'udemy-downloader-udemy-downloader:latest'
    // Docker Desktop on Windows accepts forward slashes in volume specs and
    // rejects the backslashes of native paths.
    const mount = (p: string): string => p.replace(/\\/g, '/')
    const args = ['run', '--rm', '--name', containerName(job.lectureId), '-e', 'UDEMY_TOKEN']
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
      '--lecture-id',
      String(job.lectureId),
      '--filename',
      job.filename,
      ...(job.config.extraArgs ?? [])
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
    '--lecture-id',
    String(job.lectureId),
    '--filename',
    job.filename,
    ...(job.config.extraArgs ?? [])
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
