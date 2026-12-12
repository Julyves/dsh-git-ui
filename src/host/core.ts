/**
 * 不依赖框架的快照编排：会话 cwd 解析 + git 命令序列 + 冻结的 GitSnapshot 组装。
 * 每个依赖都以结构化方式注入，因此整条流程无需 cordis 运行时即可测试；
 * cordis 外壳（GitStatusService）只负责把 host 服务适配成这些接口面。
 */
import { parseBranchOutput, parseLogOutput, parseStatusOutput } from './parser.ts'
import type { GitRunner } from './git.ts'
import type { GitSnapshot, GitSnapshotResult } from './types.ts'

/** 解析后的插件配置（已完成归一化；见 normalizeConfig）。 */
export interface GitStatusConfig {
  readonly timeoutMs: number
  readonly maxStatusBytes: number
  readonly maxChanges: number
  readonly defaultRefreshIntervalMs: number
  /**
   * Harness home 显式覆盖（dsh 惯例：`$DSH_HOME` → `~/.dsh` 之上的最高优先级）。
   * 插件数据存放于 `<home>/plugin-data/dsh-git-ui/`。
   */
  readonly dshHome?: string
  /**
   * 出厂预设设置(可选;来自 cordis.patch.yml config.defaultSettings)。
   * 缺省时 getPreset 返回 null,客户端回退到代码内 DEFAULT_SETTINGS。
   * 结构性透传(不校验)——wire 边界(客户端 zod)做最终校验。
   */
  readonly defaultSettings?: unknown
}

/** 会话身份查询：先查活跃会话，回退到持久化记录。 */
export interface SessionLookup {
  /** 活跃会话的 cwd；会话是冷的或不在内存中时为 undefined。 */
  liveCwd(sessionId: string): string | undefined
  /**
   * 会话是否存活于内存中。用于区分「活跃但其 cwd 未知」与「完全不活跃」：
   * 前者绝不能回落查持久化记录（首次 flush 之前可能还没有记录），
   * 也不能被报成 session-not-found。
   */
  liveKnown(sessionId: string): boolean
  /**
   * 持久化的会话元数据；不存在持久化会话时解析为 undefined，
   * 否则解析为 `{ cwd }`（cwd 可能为 undefined）。
   */
  persistedMeta(sessionId: string): Promise<{ readonly cwd?: string } | undefined>
}

/** 文件系统原语（node:fs/promises 的切片）。 */
export interface FsLike {
  realpath(path: string): Promise<string>
  stat(path: string): Promise<{ isDirectory(): boolean }>
}

/** 快照流程在会话查询之外所需的全部依赖。 */
export interface SnapshotDeps {
  readonly run: GitRunner
  readonly fs: FsLike
  readonly sessions: SessionLookup
  /** 可注入的时钟，用于确定性测试。 */
  readonly now?: () => number
  /** 调用方取消（Remote 的 `signal` slot）：中止进行中的 git 运行。 */
  readonly signal?: AbortSignal
}

/** normalizeConfig 在值缺失或非法时应用的默认值。 */
export const DEFAULT_CONFIG: GitStatusConfig = {
  timeoutMs: 5000,
  maxStatusBytes: 4 * 1024 * 1024,
  maxChanges: 100,
  defaultRefreshIntervalMs: 30_000,
}

/** 把原始 patch 配置值强制转换为校验过的 GitStatusConfig。 */
export function normalizeConfig(raw: unknown): GitStatusConfig {
  const value = (raw ?? {}) as Record<string, unknown>
  const numberOr = (key: string, fallback: number): number => {
    const candidate = value[key]
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0
      ? candidate
      : fallback
  }
  return {
    timeoutMs: numberOr('timeoutMs', DEFAULT_CONFIG.timeoutMs) || DEFAULT_CONFIG.timeoutMs,
    maxStatusBytes: numberOr('maxStatusBytes', DEFAULT_CONFIG.maxStatusBytes) || DEFAULT_CONFIG.maxStatusBytes,
    maxChanges: Math.floor(numberOr('maxChanges', DEFAULT_CONFIG.maxChanges) || DEFAULT_CONFIG.maxChanges),
    defaultRefreshIntervalMs: numberOr('defaultRefreshIntervalMs', DEFAULT_CONFIG.defaultRefreshIntervalMs),
    ...(typeof value.dshHome === 'string' && value.dshHome !== ''
      ? { dshHome: value.dshHome }
      : {}),
    ...(typeof value.defaultSettings === 'object' && value.defaultSettings !== null
      ? { defaultSettings: value.defaultSettings }
      : {}),
  }
}

/** cwd 解析步骤的结果。 */
type CwdResolution =
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly error: Extract<GitSnapshotResult, { ok: false }>['error'] }

async function resolveCwd(sessions: SessionLookup, sessionId: string): Promise<CwdResolution> {
  const live = sessions.liveCwd(sessionId)
  if (live !== undefined) return { ok: true, cwd: live }
  // live 但 cwd 缺失(会话刚建、尚未产出 working-directory/change 且 header 无
  // cwd):这是「有会话但不知道目录」,与「没有这个会话」是两种用户可见故障,
  // 不能合并成 session-not-found;也不能去查持久化记录(可能还没落盘)。
  if (sessions.liveKnown(sessionId)) return { ok: false, error: { code: 'cwd-unavailable', sessionId } }
  const persisted = await sessions.persistedMeta(sessionId)
  if (persisted === undefined) return { ok: false, error: { code: 'session-not-found', sessionId } }
  if (persisted.cwd === undefined) return { ok: false, error: { code: 'cwd-unavailable', sessionId } }
  return { ok: true, cwd: persisted.cwd }
}

/** 把失败的运行结果归类为快照失败。 */
function runFailure(result: { readonly timedOut: boolean }, detail: string): Extract<GitSnapshotResult, { ok: false }>['error'] {
  return result.timedOut ? { code: 'timeout' } : { code: 'git-unavailable', detail }
}

/** 运行一条命令，把 spawn 层失败映射为快照失败。 */
export async function runCommand(
  runner: GitRunner,
  argv: readonly string[],
  cwd: string,
  label: string,
  signal?: AbortSignal,
): Promise<{ readonly run: Awaited<ReturnType<GitRunner['run']>> } | { readonly failure: Extract<GitSnapshotResult, { ok: false }>['error'] }> {
  try {
    return { run: await runner.run(argv, { cwd, ...(signal === undefined ? {} : { signal }) }) }
  } catch (error) {
    return { failure: { code: 'git-unavailable', detail: `${label}: ${error instanceof Error ? error.message : String(error)}` } }
  }
}

/**
 * 解析会话的仓库工作区：cwd（活跃或持久化）、经 realpath 处理后的目录，
 * 以及通过 `rev-parse --show-toplevel` 得到的 git 工作树根目录。
 * 由快照流程与操作执行器共用。
 */
export type WorkspaceResolution =
  | { readonly ok: true; readonly cwd: string; readonly root: string }
  | { readonly ok: false; readonly error: Extract<GitSnapshotResult, { ok: false }>['error'] }

export async function resolveWorkspace(
  deps: SnapshotDeps,
  sessionId: string,
): Promise<WorkspaceResolution> {
  const resolved = await resolveCwd(deps.sessions, sessionId)
  if (!resolved.ok) return { ok: false, error: resolved.error }

  let realCwd: string
  try {
    realCwd = await deps.fs.realpath(resolved.cwd)
    const stat = await deps.fs.stat(realCwd)
    if (!stat.isDirectory()) {
      return { ok: false, error: { code: 'path-not-found', path: realCwd } }
    }
  } catch {
    return { ok: false, error: { code: 'path-not-found', path: resolved.cwd } }
  }

  const toplevel = await runCommand(deps.run, ['git', 'rev-parse', '--show-toplevel'], realCwd, 'rev-parse', deps.signal)
  if ('failure' in toplevel) return { ok: false, error: toplevel.failure }
  if (toplevel.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  if (toplevel.run.exitCode !== 0) {
    // exit 128 同时涵盖「不是 git 仓库」（普通目录）与其他 git 失败
    //（可疑所有权、工作树不可读……）。只有前者是稳定的非仓库状态；
    // 其余一切以 git-unavailable 带上真实原因呈现，而不是给出
    // 误导性的「no git repository」pill。
    const stderr = toplevel.run.stderr
    if (!stderr.includes('not a git repository')) {
      return { ok: false, error: runFailure(toplevel.run, `git rev-parse failed: ${stderr.trim() || `exit ${String(toplevel.run.exitCode)}`}`) }
    }
    return { ok: false, error: { code: 'not-a-git-repo' } }
  }
  const root = toplevel.run.stdout.trim()
  if (root === '') return { ok: false, error: { code: 'not-a-git-repo' } }
  return { ok: true, cwd: realCwd, root }
}

/**
 * 为一个会话工作目录构建一份冻结的 GitSnapshot。
 * 命令序列（全部只读；第一条之后的命令都以仓库根目录为 cwd）：
 *   1. `git rev-parse --show-toplevel`      — 仓库探测（exit 128 → not-a-git-repo）
 *   2. `git branch --show-current`          — 分离头指针时为 null
 *   3. `git rev-parse --short HEAD`         — 仓库无提交时为 null + unborn
 *   4. `git status --porcelain=v1 -z --branch --untracked-files=all`
 *   5. `git log -n 5 --format=%H%x1f%h%x1f%s%x1f%an%x1f%aI`
 *
 * --untracked-files=all：git 默认 normal 模式会把整目录未跟踪折叠为单条
 * `?? dir/`（尾斜杠）且不枚举其内部文件——隐藏目录（.agent/.tianqi 等）的
 * 变更因此从不进入变更清单。`all` 强制逐文件枚举（与 IDEA / VSCode 一致），
 * 内部文件得以展示；maxChanges 截断列表、maxStatusBytes spill 保计数精确，
 * 超大未跟踪树（如未 gitignore 的构建产物）经此路径优雅降级。
 */
export async function snapshotForSession(
  deps: SnapshotDeps,
  config: GitStatusConfig,
  sessionId: string,
): Promise<GitSnapshotResult> {
  const workspace = await resolveWorkspace(deps, sessionId)
  if (!workspace.ok) return { ok: false, error: workspace.error }
  const root = workspace.root

  const branchRun = await runCommand(deps.run, ['git', 'branch', '--show-current'], root, 'branch', deps.signal)
  if ('failure' in branchRun) return { ok: false, error: branchRun.failure }
  if (branchRun.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  const branch = branchRun.run.exitCode === 0 ? parseBranchOutput(branchRun.run.stdout) : null

  const headRun = await runCommand(deps.run, ['git', 'rev-parse', '--short', 'HEAD'], root, 'rev-parse HEAD', deps.signal)
  if ('failure' in headRun) return { ok: false, error: headRun.failure }
  if (headRun.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  // 失败的 HEAD 读取（非超时）只会让哈希为 null：权威的 unborn 标记来自
  // 下面的 status 头部（`## No commits yet on main`），因此损坏的仓库
  // 绝不会被误报为「no commits」。
  const head = headRun.run.exitCode === 0 ? (headRun.run.stdout.trim() || null) : null

  // --untracked-files=all：强制枚举未跟踪目录内部文件（根因修复——见模块注释）。
  const status = await runCommand(deps.run, ['git', 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'], root, 'status', deps.signal)
  if ('failure' in status) return { ok: false, error: status.failure }
  if (status.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  if (status.run.exitCode !== 0) {
    return { ok: false, error: runFailure(status.run, `git status exited ${String(status.run.exitCode)}`) }
  }
  const parsed = parseStatusOutput(status.run.stdout, config.maxChanges)

  const log = await runCommand(deps.run, ['git', 'log', '-n', '5', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI'], root, 'log', deps.signal)
  if ('failure' in log) return { ok: false, error: log.failure }
  if (log.run.timedOut) return { ok: false, error: { code: 'timeout' } }
  const recentCommits = log.run.exitCode === 0 ? parseLogOutput(log.run.stdout) : []

  const checkedAt = deps.now?.() ?? Date.now()
  const snapshot: GitSnapshot = {
    root,
    branch,
    head,
    unborn: parsed.unborn,
    dirty: parsed.staged + parsed.modified + parsed.untracked > 0,
    staged: parsed.staged,
    modified: parsed.modified,
    untracked: parsed.untracked,
    ahead: parsed.ahead,
    behind: parsed.behind,
    lastCommit: recentCommits[0] ?? null,
    recentCommits,
    changes: parsed.changes,
    truncated: parsed.truncated || ('run' in status && status.run.stdoutLossy),
    refreshIntervalMs: config.defaultRefreshIntervalMs,
    checkedAt,
  }
  return { ok: true, value: snapshot }
}
