import { afterEach, describe, expect, it } from 'vitest'
import { createGitRunner } from '../src/host/git.ts'
import { gitInit, makeTempDir, realSubprocess, type ChildSpawnSpec } from './helpers.ts'
import { realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const temps: string[] = []
async function tempDir(): Promise<string> {
  const dir = await makeTempDir()
  temps.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('createGitRunner', () => {
  it('runs a command and collects stdout', async () => {
    const dir = await tempDir()
    await gitInit(dir)
    const runner = createGitRunner(realSubprocess(), 5000, 1024 * 1024)
    const result = await runner.run(['git', 'rev-parse', '--show-toplevel'], { cwd: dir })
    expect(result.exitCode).toBe(0)
    // macOS 上 /var 是指向 /private/var 的符号链接;与 realpath 比较。
    expect(result.stdout.trim()).toBe(await realpath(dir))
    expect(result.timedOut).toBe(false)
  })

  it('surfaces a non-zero exit code (not a git repo)', async () => {
    const dir = await tempDir()
    const runner = createGitRunner(realSubprocess(), 5000, 1024 * 1024)
    const result = await runner.run(['git', 'rev-parse', '--show-toplevel'], { cwd: dir })
    expect(result.exitCode).toBe(128)
    expect(result.stderr).toContain('not a git repository')
  })

  it('flags a timed-out run', async () => {
    const dir = await tempDir()
    const runner = createGitRunner(realSubprocess(), 50, 1024 * 1024)
    const result = await runner.run(['sleep', '1'], { cwd: dir })
    expect(result.timedOut).toBe(true)
  }, 10_000)

  it('rejects on spawn-level failure (missing executable)', async () => {
    const dir = await tempDir()
    const runner = createGitRunner(realSubprocess(), 5000, 1024 * 1024)
    await expect(runner.run(['/definitely/not/a/real/binary'], { cwd: dir })).rejects.toThrow()
  })

  it('accepts the structural spec shape the host subprocess service uses', async () => {
    // 编译期检查:适配器的 spec 与 host 契约切片一致。
    const spec: ChildSpawnSpec = {
      argv: ['git', '--version'],
      cwd: '/tmp',
      stdio: { stdout: { collect: { maxBytes: 1024 } }, stderr: { collect: { maxBytes: 1024 } } },
      graceMs: 200,
    }
    expect(spec.argv).toBeDefined()
  })

  it('recovers the complete stdout from the spill file when the tail is lossy', async () => {
    const spillPath = join(await tempDir(), 'spill.log')
    const full = '## main\u0000 M a.txt\u0000?? u.txt\u0000'
    await writeFile(spillPath, full, 'utf8')
    // fake host 上报的是有损尾部(头部被丢弃),同时给出存有完整
    // 流的 spill 文件——runner 必须优先采用 spill 文件。
    const fake: SubprocessLike = {
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: '?? u.txt\u0000', lossy: true, spillPath }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    }
    const runner = createGitRunner(fake, 5000, 1024)
    const result = await runner.run(['git', 'status'], { cwd: '/tmp' })
    expect(result.stdout).toBe(full)
    expect(result.stdoutLossy).toBe(false)
  })

  it('keeps the tail and marks lossy when no spill file is available', async () => {
    const fake: SubprocessLike = {
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: '?? u.txt\u0000', lossy: true }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    }
    const runner = createGitRunner(fake, 5000, 1024)
    const result = await runner.run(['git', 'status'], { cwd: '/tmp' })
    expect(result.stdout).toBe('?? u.txt\u0000')
    expect(result.stdoutLossy).toBe(true)
  })

  it('falls back to the tail when the spill file cannot be read', async () => {
    const fake: SubprocessLike = {
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: '?? u.txt\u0000', lossy: true, spillPath: '/definitely/missing/spill.log' }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    }
    const runner = createGitRunner(fake, 5000, 1024)
    const result = await runner.run(['git', 'status'], { cwd: '/tmp' })
    expect(result.stdout).toBe('?? u.txt\u0000')
    expect(result.stdoutLossy).toBe(true)
  })

  it('aborts the run when the caller passes an aborted signal', async () => {
    let spawnedSignal: AbortSignal | undefined
    const fake: SubprocessLike = {
      spawn: (spec) => {
        spawnedSignal = spec.signal
        // host 对已中止的 signal 会在 spawn 之前抛错。
        if (spec.signal?.aborted === true) {
          return { done: Promise.reject(new Error('aborted before spawn')), collected: {} }
        }
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          collected: {
            stdout: { readFrom: () => ({ text: '', lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
      },
    }
    const runner = createGitRunner(fake, 5000, 1024)
    const aborted = new AbortController()
    aborted.abort()
    const result = await runner.run(['git', 'status'], { cwd: '/tmp', signal: aborted.signal })
    expect(spawnedSignal?.aborted).toBe(true)
    expect(result.timedOut).toBe(true)
  })

  it('closes stdin for git commands (fd0 → /dev/null)', async () => {
    let spawnedStdin: unknown
    const fake: SubprocessLike = {
      spawn: (spec) => {
        spawnedStdin = spec.stdio.stdin
        return {
          done: Promise.resolve({ exitCode: 0, signal: null }),
          collected: {
            stdout: { readFrom: () => ({ text: '', lossy: false }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
        }
      },
    }
    await createGitRunner(fake, 5000, 1024).run(['git', 'status'], { cwd: '/tmp' })
    expect(spawnedStdin).toBe('ignore')
  })

  it('maps a synchronous spawn abort (pre-aborted signal) to timedOut', async () => {
    // dsh 的 provider 在 signal 已中止时**同步**抛 AbortError
    // (subprocess-local/src/spawn.ts:164-178)。不接住的话,客户端取消会被
    // runCommand 误报成 git-unavailable。
    const fake: SubprocessLike = {
      spawn: () => {
        const error = new Error('aborted before spawn: user cancel')
        error.name = 'AbortError'
        throw error
      },
    }
    const runner = createGitRunner(fake, 5000, 1024)
    const aborted = new AbortController()
    aborted.abort()
    const result = await runner.run(['git', 'status'], { cwd: '/tmp', signal: aborted.signal })
    expect(result).toEqual({ exitCode: null, stdout: '', stderr: '', timedOut: true, stdoutLossy: false })
  })

  it('rethrows a synchronous spawn failure when not aborted (git-unavailable path)', async () => {
    const fake: SubprocessLike = {
      spawn: () => {
        throw new Error('spawn git ENOENT')
      },
    }
    await expect(createGitRunner(fake, 5000, 1024).run(['git', 'status'], { cwd: '/tmp' })).rejects.toThrow('spawn git ENOENT')
  })
})

/** runner 层行为测试用的最小 SubprocessLike。 */
interface SubprocessLike {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: {
      /** git 命令必须关掉 stdin(fd0 → /dev/null),否则等输入的命令会挂到超时。 */
      stdin?: 'ignore'
      stdout: { collect: { maxBytes: number } }
      stderr: { collect: { maxBytes: number } }
    }
    graceMs: number
    signal?: AbortSignal
  }): {
    done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
    collected: {
      stdout?: { readFrom(fromByte: number): { text: string; lossy: boolean; spillPath?: string } }
      stderr?: { readFrom(fromByte: number): { text: string; lossy: boolean; spillPath?: string } }
    }
  }
}
