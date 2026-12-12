/**
 * 基于 host subprocess 服务的 git 命令执行适配层。
 *
 * 本组件只需要 subprocess 契约中极小的一片；在此以结构化方式声明它
 * （而不依赖 npm 包——该包的 registry 链不完整），可让插件独立构建，
 * 同时保持与 host 的 `subprocess` 服务线上兼容。
 */
import { readFile } from 'node:fs/promises'

/** 单个收集流的处置方式（与 host 的 SubprocessCollect 对应）。 */
interface CollectDisposition {
  readonly collect: {
    readonly maxBytes: number
    /**
     * spill 处置：当流溢出内存尾部时，host 会把完整流追加写入一个私有
     * spill 文件（受此上限约束），并由 `readFrom` 报告其路径。若没有它，
     * 就只有尾部被保留，头部（及其变更计数）会丢失。
     */
    readonly spill?: { readonly maxBytes: number }
  }
}

/** host subprocess spawn 规格的结构化切片。 */
interface SpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    /**
     * stdin 处置:固定 'ignore'(fd0 指 /dev/null)。git 的读命令不需要输入,
     * 但需要凭据的仓库会尝试读 fd0/凭据助手;留着继承的 stdin 会让这类命令
     * 一直等输入直到超时。dsh 的 SubprocessStdinMode 合法值之一是 'ignore'。
     */
    readonly stdin: 'ignore'
    readonly stdout: CollectDisposition
    readonly stderr: CollectDisposition
  }
  readonly graceMs: number
  readonly signal?: AbortSignal
}

/** host subprocess 句柄的结构化切片（collect 模式的输出）。 */
interface SpawnHandle {
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal: NodeJS.Signals | null }>
  readonly collected: {
    readonly stdout?: {
      readFrom(fromByte: number): { readonly text: string; readonly lossy: boolean; readonly spillPath?: string }
    }
    readonly stderr?: {
      readFrom(fromByte: number): { readonly text: string; readonly lossy: boolean; readonly spillPath?: string }
    }
  }
}

/** 适配层所消费的最小 subprocess 服务面。 */
export interface SubprocessLike {
  spawn(spec: SpawnSpec): SpawnHandle
}

/** 单条 git 命令的结果。 */
export interface GitRunResult {
  /** 进程退出码；被信号终止时为 null。 */
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  /** 当运行被我们的超时（或调用方的信号）杀掉时为 true。 */
  readonly timedOut: boolean
  /**
   * 当最终 stdout 文本仍不完整时为 true：收集的输出溢出了其字节上限，
   * 且 spill 文件也不可用（host 未配置 spill，或 spill 上限同样溢出）。
   */
  readonly stdoutLossy: boolean
}

/** 快照编排所使用的运行原语。 */
export interface GitRunner {
  run(argv: readonly string[], opts: { readonly cwd: string; readonly signal?: AbortSignal }): Promise<GitRunResult>
}

/**
 * 把 host subprocess 服务适配成带每命令超时的 `GitRunner`。超时的运行会
 * 以 `timedOut: true` resolve（绝不 reject）；只有 spawn 层失败
 *（例如未安装 git）才 reject。
 *
 * 溢出处理：stdout/stderr 收集时使用 `maxBytes * 16` 的 spill 上限
 *（默认 4 MiB 内存尾部 → 64 MiB spill 文件）。当尾部溢出但 spill 文件
 * 持有完整流时，运行器会读取该文件并报告 `stdoutLossy: false`——
 * 变更计数保持精确。`stdoutLossy: true` 只留给双重溢出的情形
 *（spill 也超出），此时头部确实丢失。
 */
export function createGitRunner(subprocess: SubprocessLike, timeoutMs: number, maxBytes: number): GitRunner {
  const spillMaxBytes = maxBytes * 16
  return {
    async run(argv, opts) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const signal = opts.signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, opts.signal])
        // spawn 是同步调用且可能同步 throw:预中止的信号会让 provider 直接抛
        // AbortError(packages/subprocess/subprocess-local/src/spawn.ts:164-178)。
        // 不把它纳入 try,客户端取消会被 runCommand 误映射成 git-unavailable。
        let handle: SpawnHandle
        try {
          handle = subprocess.spawn({
            argv,
            cwd: opts.cwd,
            stdio: {
              stdin: 'ignore',
              stdout: { collect: { maxBytes, spill: { maxBytes: spillMaxBytes } } },
              stderr: { collect: { maxBytes, spill: { maxBytes: spillMaxBytes } } },
            },
            graceMs: 200,
            signal,
          })
        } catch (error) {
          if (controller.signal.aborted || opts.signal?.aborted === true) {
            return { exitCode: null, stdout: '', stderr: '', timedOut: true, stdoutLossy: false }
          }
          throw error
        }
        let outcome: Awaited<SpawnHandle['done']>
        try {
          // spawn 层失败会让 `done` reject；由 abort 触发的 rejection
          // 属于超时路径，会以 timedOut resolve。
          outcome = await handle.done
        } catch (error) {
          if (controller.signal.aborted || opts.signal?.aborted === true) {
            return { exitCode: null, stdout: '', stderr: '', timedOut: true, stdoutLossy: false }
          }
          throw error
        }
        const stdout = handle.collected.stdout?.readFrom(0)
        const stderr = handle.collected.stderr?.readFrom(0)
        const stdoutResolved = await resolveStdout(stdout)
        return {
          exitCode: outcome.exitCode,
          stdout: stdoutResolved.text,
          stderr: stderr?.text ?? '',
          timedOut: controller.signal.aborted || opts.signal?.aborted === true,
          stdoutLossy: stdoutResolved.lossy,
        }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * 从 collect 读取中解析 stdout 文本：取内存尾部；或者——当读取有损且
 * host 已把完整流 spill 到文件时——取 spill 文件内容（使变更计数保持精确）。
 * spill 读取失败时回退到尾部并保持 `lossy: true`（头部确实丢失）。
 */
async function resolveStdout(
  read: { readonly text: string; readonly lossy: boolean; readonly spillPath?: string } | undefined,
): Promise<{ readonly text: string; readonly lossy: boolean }> {
  if (read === undefined) return { text: '', lossy: false }
  if (!read.lossy || read.spillPath === undefined) return { text: read.text, lossy: read.lossy }
  try {
    return { text: await readFile(read.spillPath, 'utf8'), lossy: false }
  } catch {
    return { text: read.text, lossy: true }
  }
}
