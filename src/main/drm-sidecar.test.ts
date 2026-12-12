import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCourseUrl,
  buildDefaultDrmConfig,
  buildDrmInvocation,
  classifyDrmFailure,
  cleanupDir,
  DEFAULT_DRM_CONCURRENT_DOWNLOADS,
  DEFAULT_DRM_QUALITY,
  findProducedFile,
  hasEncryptedRemnants,
  isRetryableDrmFailure,
  moveProducedFile,
  normalizeConcurrentDownloads,
  normalizeDeviceName,
  parseProgressLine,
  resolveDrmQuality,
  validateDrmConfig,
  type DrmSidecarConfig
} from './drm-sidecar'

const TOKEN = 'secret-bearer-token-value'

const baseConfig: DrmSidecarConfig = {
  enabled: true,
  launcher: 'python',
  pythonPath: 'C:/Python311/python.exe',
  cwd: 'C:/Work/python-home'
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'udeler-drm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('buildCourseUrl', () => {
  it('builds a www URL from the numeric course id', () => {
    expect(buildCourseUrl(53851893)).toBe('https://www.udemy.com/course/53851893/')
  })

  it('uses the subdomain when provided', () => {
    expect(buildCourseUrl(42, 'acme')).toBe('https://acme.udemy.com/course/42/')
  })

  it('prefers an explicit course URL (e.g. the slug from the app)', () => {
    expect(buildCourseUrl(42, 'acme', 'https://www.udemy.com/course/some-slug/')).toBe(
      'https://www.udemy.com/course/some-slug/'
    )
  })
})

describe('buildDrmInvocation (python launcher)', () => {
  const job = {
    courseId: 42,
    lectureId: 53851893,
    token: TOKEN,
    filename: '01 - Intro (10m) [ID_53851893].mov',
    outDir: 'C:/out/.drm-tmp/53851893',
    config: baseConfig
  }

  it('builds the python -m udemy_downloader invocation', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.command).toBe('C:/Python311/python.exe')
    expect(inv.cwd).toBe('C:/Work/python-home')
    expect(inv.args).toEqual([
      '-m',
      'udemy_downloader',
      'https://www.udemy.com/course/42/',
      '-o',
      'C:/out/.drm-tmp/53851893',
      '--course-id',
      '42',
      '--lecture-id',
      '53851893',
      '--filename',
      '01 - Intro (10m) [ID_53851893].mov',
      '-q',
      String(DEFAULT_DRM_QUALITY),
      '--concurrent-downloads',
      String(DEFAULT_DRM_CONCURRENT_DOWNLOADS)
    ])
  })

  it('does not duplicate --course-id when already provided in extraArgs', () => {
    const inv = buildDrmInvocation({
      ...job,
      config: { ...baseConfig, extraArgs: ['--course-id', '999'] }
    })
    expect(inv.args.filter((a) => a === '--course-id')).toHaveLength(1)
    expect(inv.args.slice(-2)).toEqual(['--course-id', '999'])
  })

  it('forwards explicit videoQuality via -q and skips -q when already in extraArgs', () => {
    const inv720 = buildDrmInvocation({ ...job, videoQuality: '720p' })
    const qIdx = inv720.args.indexOf('-q')
    expect(qIdx).toBeGreaterThan(-1)
    expect(inv720.args[qIdx + 1]).toBe('720')

    const invExtra = buildDrmInvocation({
      ...job,
      videoQuality: '720p',
      config: { ...baseConfig, extraArgs: ['--quality', '1440'] }
    })
    expect(invExtra.args).not.toContain('-q')
    expect(invExtra.args.slice(-2)).toEqual(['--quality', '1440'])
  })

  it('passes custom concurrentDownloads via --concurrent-downloads', () => {
    const inv = buildDrmInvocation({
      ...job,
      config: { ...baseConfig, concurrentDownloads: 12 }
    })
    expect(inv.args.slice(-2)).toEqual(['--concurrent-downloads', '12'])
  })

  it('does not duplicate --concurrent-downloads when already provided in extraArgs', () => {
    const inv = buildDrmInvocation({
      ...job,
      config: { ...baseConfig, concurrentDownloads: 12, extraArgs: ['-cd', '4'] }
    })
    expect(inv.args).not.toContain('--concurrent-downloads')
    expect(inv.args.slice(-2)).toEqual(['-cd', '4'])
  })

  it('passes the token via env only, never on argv', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.env.UDEMY_TOKEN).toBe(TOKEN)
    expect(inv.args.some((arg) => arg.includes(TOKEN))).toBe(false)
  })

  it('passes --device when a device is configured, stripping the extension', () => {
    const inv = buildDrmInvocation({
      ...job,
      config: { ...baseConfig, device: 'mydevice.wvd' }
    })
    expect(inv.args.slice(-2)).toEqual(['--device', 'mydevice'])
  })

  it('rejects an invalid device name', () => {
    expect(() =>
      buildDrmInvocation({ ...job, config: { ...baseConfig, device: '../evil' } })
    ).toThrow('Invalid DRM device name')
  })
})

describe('buildDrmInvocation (docker launcher)', () => {
  const dockerConfig: DrmSidecarConfig = {
    enabled: true,
    launcher: 'docker',
    image: 'udemy-downloader-udemy-downloader:latest',
    cwd: 'C:/Work/python-home'
  }
  const job = {
    courseId: 42,
    lectureId: 53851893,
    token: TOKEN,
    filename: '01 - Intro (10m) [ID_53851893].mov',
    outDir: 'C:/out/.drm-tmp/53851893',
    config: dockerConfig
  }

  it('mounts config and output dirs and runs the image', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.command).toBe('docker')
    expect(inv.args).toEqual([
      'run',
      '--rm',
      '--name',
      'udeler-drm-53851893',
      '-e',
      'UDEMY_TOKEN',
      '-e',
      'PYTHONPATH=/app',
      '-v',
      'C:/Work/python-home:/cfg',
      '-w',
      '/cfg',
      '-v',
      'C:/out/.drm-tmp/53851893:/out',
      'udemy-downloader-udemy-downloader:latest',
      'https://www.udemy.com/course/42/',
      '-o',
      '/out',
      '--course-id',
      '42',
      '--lecture-id',
      '53851893',
      '--filename',
      '01 - Intro (10m) [ID_53851893].mov',
      '-q',
      String(DEFAULT_DRM_QUALITY),
      '--concurrent-downloads',
      String(DEFAULT_DRM_CONCURRENT_DOWNLOADS)
    ])
  })

  it('keeps the token out of the docker argv', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.env.UDEMY_TOKEN).toBe(TOKEN)
    expect(inv.args.some((arg) => arg.includes(TOKEN))).toBe(false)
  })

  it('normalizes Windows backslashes in volume specs', () => {
    const inv = buildDrmInvocation({
      ...job,
      outDir: 'C:\\out\\.drm-tmp\\53851893',
      config: { ...dockerConfig, cwd: 'C:\\Work\\python-home' }
    })
    expect(inv.args).toContain('C:/Work/python-home:/cfg')
    expect(inv.args).toContain('C:/out/.drm-tmp/53851893:/out')
  })

  it('passes --device to the container', () => {
    const inv = buildDrmInvocation({
      ...job,
      config: { ...dockerConfig, device: 'device' }
    })
    expect(inv.args.slice(-2)).toEqual(['--device', 'device'])
  })
})

describe('buildDrmInvocation (bundled launcher)', () => {
  const bundledConfig: DrmSidecarConfig = {
    enabled: true,
    launcher: 'bundled',
    sidecarDir: 'C:/app/resources/sidecar',
    cwd: 'C:/Work/python-home'
  }
  const job = {
    courseId: 42,
    lectureId: 53851893,
    token: TOKEN,
    filename: '01 - Intro (10m) [ID_53851893].mov',
    outDir: 'C:/out/.drm-tmp/53851893',
    config: bundledConfig
  }

  it('runs the packaged drm_sidecar.exe with the engine argv', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.command).toBe(
      path.join('C:/app/resources/sidecar', 'drm_sidecar', 'drm_sidecar.exe')
    )
    expect(inv.cwd).toBe('C:/Work/python-home')
    expect(inv.args).toEqual([
      'https://www.udemy.com/course/42/',
      '-o',
      'C:/out/.drm-tmp/53851893',
      '--course-id',
      '42',
      '--lecture-id',
      '53851893',
      '--filename',
      '01 - Intro (10m) [ID_53851893].mov',
      '-q',
      String(DEFAULT_DRM_QUALITY),
      '--concurrent-downloads',
      String(DEFAULT_DRM_CONCURRENT_DOWNLOADS)
    ])
  })

  it('prepends the bundled bin dir to PATH', () => {
    const inv = buildDrmInvocation(job)
    const binDir = path.join('C:/app/resources/sidecar', 'bin')
    expect(inv.env.PATH?.startsWith(`${binDir}${path.delimiter}`)).toBe(true)
  })

  it('keeps the token out of the argv', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.env.UDEMY_TOKEN).toBe(TOKEN)
    expect(inv.args.some((arg) => arg.includes(TOKEN))).toBe(false)
  })

  it('requires a sidecar directory', () => {
    expect(() =>
      buildDrmInvocation({ ...job, config: { ...bundledConfig, sidecarDir: undefined } })
    ).toThrow('sidecar directory')
  })

  it('passes --device to the bundled engine', () => {
    const inv = buildDrmInvocation({ ...job, config: { ...bundledConfig, device: 'device' } })
    expect(inv.args.slice(-2)).toEqual(['--device', 'device'])
  })
})

describe('resolveDrmQuality', () => {
  it('caps Auto, Highest, and missing values at 1080p for Widevine L3 compatibility', () => {
    expect(resolveDrmQuality(undefined)).toBe(1080)
    expect(resolveDrmQuality('Auto')).toBe(1080)
    expect(resolveDrmQuality('Highest')).toBe(1080)
    expect(resolveDrmQuality('')).toBe(1080)
  })

  it('maps Lowest to 360 and parses explicit numeric resolutions', () => {
    expect(resolveDrmQuality('Lowest')).toBe(360)
    expect(resolveDrmQuality('1080p')).toBe(1080)
    expect(resolveDrmQuality('720p')).toBe(720)
    expect(resolveDrmQuality('480p')).toBe(480)
    expect(resolveDrmQuality('360p')).toBe(360)
  })

  it('falls back to 1080 on unknown labels and clamps extreme values', () => {
    expect(resolveDrmQuality('banana')).toBe(1080)
    expect(resolveDrmQuality('9999p')).toBe(4320)
  })
})

describe('normalizeConcurrentDownloads', () => {
  it('defaults to 8 when omitted or non-finite', () => {
    expect(normalizeConcurrentDownloads(undefined)).toBe(8)
    expect(normalizeConcurrentDownloads(Number.NaN)).toBe(8)
  })

  it('clamps to the engine supported range 1..30', () => {
    expect(normalizeConcurrentDownloads(0)).toBe(1)
    expect(normalizeConcurrentDownloads(-5)).toBe(1)
    expect(normalizeConcurrentDownloads(12)).toBe(12)
    expect(normalizeConcurrentDownloads(50)).toBe(30)
  })
})

describe('normalizeDeviceName', () => {
  it('trims and strips the .wvd extension', () => {
    expect(normalizeDeviceName('  mydevice.wvd ')).toBe('mydevice')
  })

  it('rejects paths and empty names', () => {
    expect(normalizeDeviceName('../evil')).toBe('')
    expect(normalizeDeviceName('a/b')).toBe('')
    expect(normalizeDeviceName('   ')).toBe('')
  })
})

describe('parseProgressLine', () => {
  it('parses a PROGRESS json line', () => {
    expect(parseProgressLine('noise PROGRESS:{"phase":"muxing","percent":90}')).toEqual({
      phase: 'muxing',
      percent: 90
    })
  })

  it('returns null without the prefix', () => {
    expect(parseProgressLine('[INFO] just a log line')).toBeNull()
  })

  it('returns null on malformed json', () => {
    expect(parseProgressLine('PROGRESS:{not json')).toBeNull()
  })
})

describe('findProducedFile', () => {
  it('finds the nested [ID_<id>] file', () => {
    const root = makeTempDir()
    const chapterDir = path.join(root, 'course', '01 - Chapter')
    fs.mkdirSync(chapterDir, { recursive: true })
    const produced = path.join(chapterDir, '01 - Intro [ID_53851893].mov')
    fs.writeFileSync(produced, 'video')

    expect(findProducedFile(root, 53851893)).toBe(produced)
  })

  it('returns null when no file matches the lecture id', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'other [ID_999].mov'), 'video')
    expect(findProducedFile(root, 53851893)).toBeNull()
  })
})

describe('hasEncryptedRemnants', () => {
  it('detects encrypted segments left behind after a decryption failure', () => {
    const root = makeTempDir()
    const chapterDir = path.join(root, 'course', '01 - Chapter')
    fs.mkdirSync(chapterDir, { recursive: true })
    fs.writeFileSync(path.join(chapterDir, '53851933.encrypted.mp4'), 'x')
    expect(hasEncryptedRemnants(root)).toBe(true)
  })

  it('returns false for a clean or missing directory', () => {
    expect(hasEncryptedRemnants(makeTempDir())).toBe(false)
    expect(hasEncryptedRemnants(path.join(os.tmpdir(), 'does-not-exist-udeler'))).toBe(false)
  })
})

describe('classifyDrmFailure', () => {
  it('explains the missing-key/no-device case', () => {
    const reason = classifyDrmFailure(
      'ERROR: No key found and no device is available to make a license request, skipping!',
      makeTempDir()
    )
    expect(reason).toContain('keyfile.json')
    expect(reason).toContain('.wvd')
  })

  it('classifies non-0 downloader exit even when encrypted remnants exist', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, '56855615.encrypted.mp4.part'), 'x')
    const reason = classifyDrmFailure(
      '[06:42:20] WARNING: Return code from the downloader was non-0 (error), skipping!',
      root
    )
    expect(reason).toContain('downloader failed')
    expect(reason).not.toContain('missing content key')
  })

  it('explains encrypted remnants when no diagnostic line is available', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'lecture.encrypted.m4a'), 'x')
    expect(classifyDrmFailure('', root)).toContain('could not decrypt')
  })

  it('returns an empty string when nothing is known', () => {
    expect(classifyDrmFailure('unrelated output', makeTempDir())).toBe('')
  })
})

describe('isRetryableDrmFailure', () => {
  it('retries transient downloader, network, and non-zero exit failures', () => {
    expect(
      isRetryableDrmFailure(
        'DRM sidecar: the downloader failed while fetching encrypted stream segments (network/downloader error).'
      )
    ).toBe(true)
    expect(isRetryableDrmFailure('DRM sidecar exited with code 1. ECONNRESET')).toBe(true)
    expect(isRetryableDrmFailure('DRM sidecar: request timed out')).toBe(true)
  })

  it('does not retry missing keys, invalid device config, or cancellations', () => {
    expect(isRetryableDrmFailure('USER_CANCELED')).toBe(false)
    expect(
      isRetryableDrmFailure(
        'DRM sidecar: the engine downloaded the encrypted stream but could not decrypt it (missing content key).'
      )
    ).toBe(false)
    expect(
      isRetryableDrmFailure(
        'DRM sidecar: no content key for this lecture and no Widevine device configured.'
      )
    ).toBe(false)
    expect(isRetryableDrmFailure('Invalid DRM device name: ../bad')).toBe(false)
    expect(isRetryableDrmFailure('Bundled launcher requires a sidecar directory')).toBe(false)
  })
})

describe('buildDefaultDrmConfig', () => {
  it('is disabled by default and points cwd at userData', () => {
    const config = buildDefaultDrmConfig('C:/userData')
    expect(config.enabled).toBe(false)
    expect(config.launcher).toBe('bundled')
    expect(config.cwd).toBe('C:/userData')
    expect(config.image).toBe('udemy-downloader-udemy-downloader:latest')
    expect(config.concurrentDownloads).toBe(DEFAULT_DRM_CONCURRENT_DOWNLOADS)
  })
})

describe('validateDrmConfig', () => {
  const base: DrmSidecarConfig = {
    enabled: true,
    launcher: 'docker',
    image: 'udemy-downloader-udemy-downloader:latest',
    cwd: ''
  }

  it('fails when no config folder is set', () => {
    const result = validateDrmConfig(base)
    expect(result.ok).toBe(false)
    expect(result.configDirExists).toBe(false)
    expect(result.messages.length).toBeGreaterThan(0)
  })

  it('passes with a keyfile.json in the config folder', () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'keyfile.json'), '{"kid":"key"}')
    const result = validateDrmConfig({ ...base, cwd: dir })
    expect(result.ok).toBe(true)
    expect(result.keyfileFound).toBe(true)
    expect(result.deviceCount).toBe(0)
  })

  it('passes with a .wvd device and no keyfile', () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, 'devices'))
    fs.writeFileSync(path.join(dir, 'devices', 'device.wvd'), 'wvd')
    const result = validateDrmConfig({ ...base, cwd: dir })
    expect(result.ok).toBe(true)
    expect(result.keyfileFound).toBe(false)
    expect(result.deviceCount).toBe(1)
    expect(result.devices).toEqual(['device'])
  })

  it('accepts a configured device that exists', () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, 'devices'))
    fs.writeFileSync(path.join(dir, 'devices', 'phone.wvd'), 'wvd')
    const result = validateDrmConfig({ ...base, cwd: dir, device: 'phone' })
    expect(result.ok).toBe(true)
  })

  it('flags a configured device that does not exist', () => {
    const dir = makeTempDir()
    fs.mkdirSync(path.join(dir, 'devices'))
    fs.writeFileSync(path.join(dir, 'devices', 'phone.wvd'), 'wvd')
    const result = validateDrmConfig({ ...base, cwd: dir, device: 'tablet' })
    expect(result.ok).toBe(false)
    expect(result.messages.some((m) => m.includes('tablet.wvd'))).toBe(true)
  })

  it('fails when the folder has neither keyfile nor device', () => {
    const dir = makeTempDir()
    const result = validateDrmConfig({ ...base, cwd: dir })
    expect(result.ok).toBe(false)
    expect(result.messages.some((m) => m.includes('No keyfile.json'))).toBe(true)
  })

  it('fails when the docker image is empty even with a keyfile', () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'keyfile.json'), '{}')
    const result = validateDrmConfig({ ...base, image: '', cwd: dir })
    expect(result.ok).toBe(false)
    expect(result.messages.some((m) => m.includes('Docker image'))).toBe(true)
  })

  it('fails when the python launcher has no path', () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'keyfile.json'), '{}')
    const result = validateDrmConfig({ ...base, launcher: 'python', pythonPath: '', cwd: dir })
    expect(result.ok).toBe(false)
    expect(result.messages.some((m) => m.includes('Python path'))).toBe(true)
  })

  it('flags a missing bundled executable when sidecarDir is set', () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'keyfile.json'), '{}')
    const result = validateDrmConfig({
      enabled: true,
      launcher: 'bundled',
      sidecarDir: dir,
      cwd: dir
    })
    expect(result.ok).toBe(false)
    expect(result.messages.some((m) => m.includes('Bundled sidecar'))).toBe(true)
  })

  it('flags out-of-range or non-integer concurrentDownloads', () => {
    const dir = makeTempDir()
    fs.writeFileSync(path.join(dir, 'keyfile.json'), '{}')
    expect(validateDrmConfig({ ...base, cwd: dir, concurrentDownloads: 0 }).ok).toBe(false)
    expect(validateDrmConfig({ ...base, cwd: dir, concurrentDownloads: 31 }).ok).toBe(false)
    expect(validateDrmConfig({ ...base, cwd: dir, concurrentDownloads: 4.5 }).ok).toBe(false)
    expect(validateDrmConfig({ ...base, cwd: dir, concurrentDownloads: 8 }).ok).toBe(true)
  })
})

describe('moveProducedFile / cleanupDir', () => {
  it('moves the file preserving content and cleans the temp dir', () => {
    const root = makeTempDir()
    const source = path.join(root, 'nested', 'file [ID_1].mov')
    fs.mkdirSync(path.dirname(source), { recursive: true })
    fs.writeFileSync(source, 'payload')

    const destDir = makeTempDir()
    const destination = path.join(destDir, 'final.mov')
    moveProducedFile(source, destination)

    expect(fs.readFileSync(destination, 'utf8')).toBe('payload')
    expect(fs.existsSync(source)).toBe(false)

    cleanupDir(root)
    expect(fs.existsSync(root)).toBe(false)
  })
})
