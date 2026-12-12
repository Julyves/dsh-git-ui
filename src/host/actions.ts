/**
 * 不依赖框架的 git 管理操作执行器。
 *
 * 分层与 `core.ts` 相同：每个依赖都以结构化方式注入，整条流程可对着真实
 * 临时 git 仓库测试而无需 cordis 运行时，`GitStatusService` 只负责把
 * host 服务适配成 `SnapshotDeps` 接口面。
 *
 * 安全模型：浏览器始终只发送 `sessionId` 加上仓库相对路径
 *（即快照 `changes` 中列出的路径）。路径会对着工作树根目录校验
 *（绝对路径与 `..` 逃逸一律拒绝），且每次 git 调用都使用 `--`，
 * 使路径永远不会被解释成选项。命令通过与只读快照流程相同的
 * subprocess 适配层运行——不涉及 shell。
 */
import { resolve, sep } from 'node:path'
import { resolveWorkspace, runCommand, snapshotForSession, type GitStatusConfig, type SnapshotDeps } from './core.ts'
import type { GitAction, GitActionResult, GitActionRequest, GitOperationErrorCode } from './types.ts'

/** 为一个操作构建命令序列，并对着根目录校验每一条路径。
 * `unborn`（仓库无任何提交）：unstage 的 `restore --staged` 以 HEAD 为参照，
 * 无 HEAD 时必败（fatal: could not resolve HEAD）——改用 `rm --cached` 把
 * 条目移出索引（等价的取消暂存语义，C3 修复）。 */
function buildArgv(action: GitAction, root: string, unborn = false): { readonly argv: readonly (readonly string[])[] } | { readonly error: string } {
  switch (action.kind) {
    case 'stage':
      return withPaths([['git', 'add', '--']], action.paths, root)
    case 'stage-all':
      return { argv: [['git', 'add', '-A']] }
    case 'unstage':
      return unborn
        ? withPaths([['git', 'rm', '--cached', '-r', '--']], action.paths, root)
        : withPaths([['git', 'restore', '--staged', '--']], action.paths, root)
    case 'unstage-all':
      return unborn
        ? { argv: [['git', 'rm', '--cached', '-r', '--', '.']] }
        : { argv: [['git', 'restore', '--staged', '--', '.']] }
    case 'discard':
      return withPaths([['git', 'restore', '--']], action.paths, root)
    case 'discard-all':
      // 先把索引重置到 HEAD，再把工作树重置到索引——即 IDE 式
      //「回滚所有已跟踪内容」的语义。
      return { argv: [['git', 'restore', '--staged', '--', '.'], ['git', 'restore', '--', '.']] }
    case 'commit': {
      // 提交信息是否为空由 runAction 校验（git-error），不在这里。
      const message = action.message.trim()
      if (action.paths === undefined || action.paths.length === 0) {
        return { argv: [['git', 'commit', '-m', message]] }
      }
      // 两步序列（IDE 式「提交所选文件」语义，含未跟踪文件）：
      // 1. `git add -- <paths>` 先把所选路径纳入索引——裸的
      //    `git commit -- <未跟踪路径>` 会报 pathspec 错误，先行暂存使其可匹配；
      // 2. `git commit -m <msg> -- <paths>` 按路径限定提交这些路径的工作区内容，
      //    其余已暂存文件不受影响。对已跟踪路径与单命令完全等价（已实测验证）。
      return withPaths([['git', 'add', '--'], ['git', 'commit', '-m', message, '--']], action.paths, root)
    }
    case 'branch-create': {
      // 名称合法性由 runAction 校验（invalid-name），不在这里。
      const from = action.from === undefined || action.from === '' ? [] : [action.from]
      return { argv: [['git', 'branch', action.name, ...from]] }
    }
    case 'branch-checkout':
      return { argv: [['git', 'checkout', action.name]] }
    case 'branch-delete':
      return { argv: [['git', 'branch', action.force === true ? '-D' : '-d', action.name]] }
    case 'fetch':
      // fetch --all --prune：拉取所有远程引用更新 + 清理已删除的远程跟踪分支。
      return { argv: [['git', 'fetch', '--all', '--prune']] }
  }
}

/**
 * 分支名在我们要关心的层面上符合 git 的 ref 名语法时即为合法：非空、
 * 仅含 ASCII ref 字符、不以 `-` 开头（选项注入防护——尽管 argv 从不经过
 * shell）、不含 `..`（ref 路径穿越）、不以 `/` 结尾、且无双斜杠。
 */
export function isValidBranchName(name: string): boolean {
  if (name === '' || name.startsWith('-') || name.includes('..') || name.endsWith('/') || name.includes('//')) return false
  return /^[A-Za-z0-9._/-]+$/.test(name)
}

/**
 * 校验仓库相对路径后追加到 `--` 之后；`prefixes` 可给出多条命令序列，
 * 校验后的路径逐一附加到每条序列（commit 所选路径即两步序列）。
 */
function withPaths(prefixes: readonly (readonly string[])[], paths: readonly string[], root: string): { readonly argv: readonly (readonly string[])[] } | { readonly error: string } {
  if (paths.length === 0) return { error: 'no paths given' }
  for (const path of paths) {
    if (!isSafePath(path, root)) return { error: `unsafe path: ${path}` }
  }
  return { argv: prefixes.map((prefix) => [...prefix, ...paths]) }
}

/**
 * 路径为仓库相对且始终位于工作树内时即为安全：拒绝绝对路径、盘符 /
 * 反斜杠，以及 `..` 逃逸（通过对着 realpath 后的根目录做路径解析来检查）。
 */
export function isSafePath(path: string, root: string): boolean {
  if (path === '') return false
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return false
  const resolved = resolve(root, path)
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return resolved === root || resolved.startsWith(prefix)
}

/** 把快照流程的失败（可能带 git-unavailable）映射成操作的错误形态。 */
export function operationError(failure: Extract<Awaited<ReturnType<typeof resolveWorkspace>>, { ok: false }>['error']): GitActionResult & { ok: false } {
  if (failure.code === 'git-unavailable') {
    return { ok: false, error: { code: 'git-error', message: failure.detail } }
  }
  return { ok: false, error: failure }
}

/**
 * 把 git 命令失败归类为可预期的业务错误（其余保持 git-error）。
 * 切分支被工作区未提交变更阻止是最常见的可预期失败：git 输出
 * "would be overwritten by checkout"（或中文本地化 "将被 checkout 覆盖"），
 * 归一化为 local-changes-block，client 据此给友好提示 + 处理变更引导。
 */
export function classifyOperationError(kind: GitAction['kind'], message: string): GitOperationErrorCode {
  if (kind === 'branch-checkout' && /would be overwritten by checkout|将被 checkout 覆盖|有未跟踪工作区文件将会被 checkout 覆盖/i.test(message)) {
    return 'local-changes-block'
  }
  return 'git-error'
}

/**
 * HEAD 是否不存在（unborn 仓库）。`--verify --quiet` 无输出、缺 HEAD 时
 * exit 1。探测本身失败（spawn/超时）按「非 unborn」处理——让后续
 * restore 命令以自己的错误呈现，不吞真实故障。
 */
async function headMissing(deps: SnapshotDeps, root: string): Promise<boolean> {
  const out = await runCommand(deps.run, ['git', 'rev-parse', '--verify', '--quiet', 'HEAD'], root, 'rev-parse HEAD', deps.signal)
  if ('failure' in out) return false
  if (out.run.timedOut) return false
  return out.run.exitCode !== 0
}

/**
 * 对会话的仓库执行一个管理操作，成功时返回刷新后的快照
 *（调用方据此重渲染，因此 UI 从不必等待下一次轮询）。
 */
export async function runAction(
  deps: SnapshotDeps,
  config: GitStatusConfig,
  request: GitActionRequest,
): Promise<GitActionResult> {
  const workspace = await resolveWorkspace(deps, request.sessionId)
  if (!workspace.ok) return operationError(workspace.error)
  const root = workspace.root

  if (request.action.kind === 'commit' && request.action.message.trim() === '') {
    return { ok: false, error: { code: 'git-error', message: 'commit message is empty' } }
  }

  const kind = request.action.kind
  if (kind === 'branch-create' || kind === 'branch-checkout' || kind === 'branch-delete') {
    const name = request.action.name
    if (!isValidBranchName(name)) {
      return { ok: false, error: { code: 'invalid-name', message: `invalid branch name: ${name}` } }
    }
  }

  // unstage 在 unborn 仓库（无 HEAD）下 restore --staged 必败——先探测，
  // 命中则 buildArgv 改用 rm --cached（C3）。
  const unborn = kind === 'unstage' || kind === 'unstage-all'
    ? await headMissing(deps, root)
    : false

  const built = buildArgv(request.action, root, unborn)
  if ('error' in built) return { ok: false, error: { code: 'invalid-path', message: built.error } }

  // 逐条运行命令序列；任一步失败即停止后续。先行命令可能已生效：
  // restore 类命令幂等可重入；两步提交若 add 成功后 commit 失败，所选路径
  // 留在暂存区（IDE 行为相同，下次重试即可成功）。
  let lastStdout = ''
  for (const argv of built.argv) {
    const outcome = await runCommand(deps.run, argv, root, `action ${request.action.kind}`, deps.signal)
    if ('failure' in outcome) return operationError(outcome.failure)
    if (outcome.run.timedOut) return { ok: false, error: { code: 'timeout' } }
    if (outcome.run.exitCode !== 0) {
      // git 会把面向用户的失败写到 stderr 或 stdout（例如干净仓库上
      // 的 `git commit` 会把 "nothing to commit" 报在 stdout）。
      const message = outcome.run.stderr.trim() || outcome.run.stdout.trim()
      const code = classifyOperationError(request.action.kind, message)
      return {
        ok: false,
        error: {
          code,
          message: message !== '' ? message : `git ${request.action.kind} exited ${String(outcome.run.exitCode)}`,
        },
      }
    }
    lastStdout = outcome.run.stdout.trim()
  }

  const snapshot = await snapshotForSession(deps, config, request.sessionId)
  if (!snapshot.ok) return operationError(snapshot.error)
  return { ok: true, snapshot: snapshot.value, ...(lastStdout === '' ? {} : { output: lastStdout }) }
}
