import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCourseUrl,
  buildDrmInvocation,
  cleanupDir,
  findProducedFile,
  moveProducedFile,
  parseProgressLine,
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
      '--lecture-id',
      '53851893',
      '--filename',
      '01 - Intro (10m) [ID_53851893].mov'
    ])
  })

  it('passes the token via env only, never on argv', () => {
    const inv = buildDrmInvocation(job)
    expect(inv.env.UDEMY_TOKEN).toBe(TOKEN)
    expect(inv.args.some((arg) => arg.includes(TOKEN))).toBe(false)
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
      '--lecture-id',
      '53851893',
      '--filename',
      '01 - Intro (10m) [ID_53851893].mov'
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
