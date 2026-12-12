/**
 * 测试辅助:由真实 `git` 二进制驱动的临时 git 仓库,
 * 外加一个 node child_process 适配器,提供 createGitRunner 所用的
 * 结构化 SubprocessLike 面。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 在指定目录中同步运行 git;返回 stdout,失败时抛出带 stderr 的错误。 */
export function git(dir: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${String(result.status)}): ${result.stderr ?? ''}`)
  }
  return result.stdout ?? ''
}

/** 同步运行 git 并返回原始结果(供断言退出码使用)。 */
export function gitStatus(dir: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** 创建临时目录并返回其绝对路径。 */
export async function makeTempDir(prefix = 'dsh-git-ui-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

/** 初始化 git 仓库并配置本地身份,可选生成一次初始提交。 */
export async function gitInit(dir: string, { commit = true, initialFile = 'readme.txt' } = {}): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test User')
  if (commit) {
    await writeFile(join(dir, initialFile), 'hello\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-m', 'initial commit')
  }
}

/** 创建裸远程仓库,添加为 origin 并把 main 推送上去。返回该远程路径。 */
export async function addBareRemote(dir: string, remoteName = 'origin'): Promise<string> {
  const remote = await mkdtemp(join(tmpdir(), 'dsh-git-ui-remote-'))
  await rm(remote, { recursive: true })
  await mkdir(remote)
  git(dir, 'init', '--bare', remote)
  git(dir, 'remote', 'add', remoteName, remote)
  git(dir, 'push', '-u', remoteName, 'main')
  return remote
}

/** 基于 node:child_process 的结构化 SubprocessLike 句柄。 */
export interface CollectedHandle {
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  readonly collected: {
    stdout?: { readFrom(fromByte: number): { text: string; lossy: boolean } }
    stderr?: { readFrom(fromByte: number): { text: string; lossy: boolean } }
  }
}

export interface ChildSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdout: { readonly collect: { readonly maxBytes: number } }
    readonly stderr: { readonly collect: { readonly maxBytes: number } }
  }
  readonly graceMs: number
  readonly signal?: AbortSignal
}

/** 由真实 git 二进制支撑的 SubprocessLike(collect 模式捕获)。 */
export function realSubprocess(): { spawn(spec: ChildSpawnSpec): CollectedHandle } {
  return {
    spawn(spec) {
      let stdout = ''
      let stderr = ''
      const child = spawn(spec.argv[0] ?? 'git', spec.argv.slice(1), {
        cwd: spec.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: spec.signal,
      })
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk })
      child.stderr.on('data', (chunk: string) => { stderr += chunk })
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code, signal) => resolve({ exitCode: code, signal: signal ?? null }))
      })
      return {
        done,
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false }) },
        },
      }
    },
  }
}
