import * as fs from 'fs'
import * as path from 'path'

const REQUIRED_BINS = ['ffmpeg.exe', 'ffprobe.exe', 'aria2c.exe', 'yt-dlp.exe']

function resolveDir(envName: string, fallback: string): string {
  const value = process.env[envName]?.trim()
  return path.resolve(value && value.length > 0 ? value : fallback)
}

function main(): void {
  const repoRoot = process.cwd()
  const engineDist = resolveDir(
    'UDELER_ENGINE_DIST',
    path.join(repoRoot, '..', 'udemy-downloader', 'dist', 'drm_sidecar')
  )
  const binSrc = resolveDir(
    'UDELER_SIDECAR_BIN',
    path.join(repoRoot, '..', 'udemy-downloader', 'sidecar-bin')
  )
  const outDir = path.join(repoRoot, 'resources', 'sidecar')

  const problems: string[] = []
  const engineExe = path.join(engineDist, 'drm_sidecar.exe')
  if (!fs.existsSync(engineExe)) problems.push(`engine exe not found: ${engineExe}`)
  for (const bin of REQUIRED_BINS) {
    const binPath = path.join(binSrc, bin)
    if (!fs.existsSync(binPath)) problems.push(`binary not found: ${binPath}`)
  }

  if (problems.length > 0) {
    console.error('[prepare-sidecar] missing inputs:')
    for (const problem of problems) console.error(`  - ${problem}`)
    console.error(
      '[prepare-sidecar] build the engine (udemy-downloader) first, or set UDELER_ENGINE_DIST / UDELER_SIDECAR_BIN.'
    )
    process.exit(1)
  }

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(path.join(outDir, 'drm_sidecar'), { recursive: true })
  fs.mkdirSync(path.join(outDir, 'bin'), { recursive: true })

  fs.cpSync(engineDist, path.join(outDir, 'drm_sidecar'), { recursive: true })
  for (const bin of REQUIRED_BINS) {
    fs.copyFileSync(path.join(binSrc, bin), path.join(outDir, 'bin', bin))
  }

  console.log(`[prepare-sidecar] assembled ${outDir}`)
  console.log(`  engine: ${engineDist}`)
  console.log(`  bin:    ${binSrc}`)
}

main()
