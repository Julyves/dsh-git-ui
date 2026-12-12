/**
 * 按会话的 Git 视图 controller（不依赖 React 的对象层）。
 * 生命周期：首次挂载时 `ensure()`，单飞的 `refresh()`，按 host 快照
 * 携带的间隔轮询（0 表示禁用），连接重置时 `resync()`，slot 拆除时
 * `dispose()`（清除定时器且不拒绝任何 Promise——进行中的工作会
 * 落在一个已撤回的视图上）。
 */
import type { GitActionResult, GitActionRequest, GitQueryRequest } from '../host/types.ts'
import type { GitObservable, GitView, GitRemoteLike, GitQueryOutcome } from '../contracts/client-platform.ts'

// 为向后兼容而重新导出 — 其他模块仍可从 controller 导入这些类型
export type { GitObservable, GitView, GitRemoteLike, GitQueryOutcome } from '../contracts/client-platform.ts'
export type { RemoteEnvelope as GitRemoteEnvelope } from '../contracts/client-platform.ts'

/** 表示「没有可监视的工作目录」的失败码——降级为低频率探针，
 * 而不是正常轮询。 */
const TERMINAL_CODES: ReadonlySet<string> = new Set(['cwd-unavailable', 'session-not-found'])

/** 尚未收到任何快照时的兜底轮询间隔（ms）。 */
const DEFAULT_POLL_MS = 30_000

/** no-cwd 状态的探针间隔：会话之后可能获得工作目录
 * （选择工作区、host 侧会话更新），而不会重新挂载 slot，
 * 因此保留一次廉价的 retry，而不是永久停摆。 */
const NO_CWD_POLL_MS = 60_000

export class GitController implements GitObservable<GitView> {
  private view: GitView = { state: 'cold' }
  private readonly listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private inflight: Promise<void> | undefined
  private disposed = false
  private pollMs: number = DEFAULT_POLL_MS

  constructor(
    private readonly remote: GitRemoteLike,
    private readonly sessionId: string,
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(): GitView {
    return this.view
  }

  /** 首次挂载（cold）或处于终态 no-cwd 之后加载一次。 */
  ensure(): void {
    if (this.view.state !== 'cold' && this.view.state !== 'no-cwd') return
    void this.refresh()
  }

  /** 单飞刷新；忙碌时共享进行中的请求。 */
  refresh(): Promise<void> {
    if (this.inflight !== undefined) return this.inflight
    if (this.disposed) return Promise.resolve()
    this.setView({ state: 'loading' })
    this.inflight = this.remote.snapshot({ sessionId: this.sessionId })
      .then((result) => {
        if (this.disposed) return
        // RPC 信封：`result.ok` 是传输/网关层的结果；业务层的
        // GitSnapshotResult（ok/value 或 ok/error）位于
        // `result.value`。
        if (!result.ok) {
          const detail = [result.error.code, result.error.message].filter(Boolean).join(': ')
          this.setView({ state: 'error', error: { code: 'git-unavailable', detail: detail || 'rpc failure' } })
          return
        }
        const inner = result.value
        if (inner.ok) {
          this.pollMs = inner.value.refreshIntervalMs
          this.setView({ state: 'ready', snapshot: inner.value })
        } else if (TERMINAL_CODES.has(inner.error.code)) {
          // 终态 no-cwd 视图：finally 分支会调度低频率
          // 探针（schedulePoll），因此这里无需显式停止。
          this.setView({ state: 'no-cwd' })
        } else {
          this.setView({ state: 'error', error: inner.error })
        }
      })
      .catch(() => {
        // 传输失败：呈现错误视图并继续轮询，以便
        // 状态自动恢复。
        if (this.disposed) return
        this.setView({ state: 'error', error: { code: 'git-unavailable', detail: 'transport failure' } })
      })
      .finally(() => {
        this.inflight = undefined
        if (!this.disposed) this.schedulePoll()
      })
    return this.inflight
  }

  /** 连接重置（重连）后重新同步。 */
  resync(): void {
    // 跳过 no-cwd：低频率探针已覆盖恢复路径，
    // 且仅凭重连不会产生工作目录。
    if (this.disposed || this.view.state === 'cold' || this.view.state === 'no-cwd') return
    void this.refresh()
  }

  /**
   * 执行一个管理操作。成功后 host 返回新鲜快照，
   * 它立即成为视图（无需等待下一轮轮询）；返回的
   * 结果让调用方展示操作反馈。与 refresh 共享
   * 单飞 slot，因此操作绝不会与轮询重叠。
   */
  run(action: GitActionRequest['action']): Promise<GitActionResult> {
    if (this.inflight !== undefined) return this.inflight.then(() => this.run(action))
    if (this.disposed) return Promise.resolve({ ok: false, error: { code: 'git-error', message: 'controller disposed' } })
    // 此处刻意不设 loading 视图：操作执行期间不得让
    // pill/panel 变空——UI 自己展示忙碌状态，而
    // 失败时保留当前视图以维持上下文。
    const promise = this.remote.run({ sessionId: this.sessionId, action })
      .then((result) => {
        if (this.disposed) return { ok: false, error: { code: 'git-error', message: 'controller disposed' } } as GitActionResult
        if (!result.ok) {
          const detail = [result.error.code, result.error.message].filter(Boolean).join(': ')
          this.setView({ state: 'error', error: { code: 'git-unavailable', detail: detail || 'rpc failure' } })
          return { ok: false, error: { code: 'git-error', message: detail || 'rpc failure' } } as GitActionResult
        }
        const inner = result.value
        if (inner.ok) {
          this.pollMs = inner.snapshot.refreshIntervalMs
          this.setView({ state: 'ready', snapshot: inner.snapshot })
        } else if (TERMINAL_CODES.has(inner.error.code)) {
          this.setView({ state: 'no-cwd' })
        }
        // 其他失败保留当前视图（作为面板的上下文）；
        // 错误回传给调用方用于展示。
        return inner
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (!this.disposed) {
          this.setView({ state: 'error', error: { code: 'git-unavailable', detail: 'transport failure' } })
        }
        return { ok: false, error: { code: 'git-error', message } } as GitActionResult
      })
      .finally(() => {
        this.inflight = undefined
        if (!this.disposed) this.schedulePoll()
      })
    this.inflight = promise.then(() => undefined)
    return promise
  }

  /**
   * 执行一次只读查询（history / diff / show / branches）。视图
   * 不受影响——结果直接返回给调用方。与其它一切操作一样
   * 排队在任何进行中的 refresh/run 之后（单飞）。
   */
  query(query: GitQueryRequest['query']): Promise<GitQueryOutcome> {
    if (this.inflight !== undefined) return this.inflight.then(() => this.query(query))
    if (this.disposed) return Promise.resolve({ ok: false, message: 'controller disposed' })
    const promise = this.remote.query({ sessionId: this.sessionId, query })
      .then((result): GitQueryOutcome => {
        if (!result.ok) {
          const detail = [result.error.code, result.error.message].filter(Boolean).join(': ')
          return { ok: false, message: detail || 'rpc failure' }
        }
        const inner = result.value
        if (inner.ok) return { ok: true, value: inner.value }
        return { ok: false, message: inner.error.message ?? inner.error.code }
      })
      .catch((error: unknown): GitQueryOutcome => {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      })
      .finally(() => {
        this.inflight = undefined
        if (!this.disposed) this.schedulePoll()
      })
    this.inflight = promise.then(() => undefined)
    return promise
  }

  /** 拆除：停止定时器；进行中的工作会落到 no-op。 */
  dispose(): void {
    this.disposed = true
    this.stopPolling()
  }

  private schedulePoll(): void {
    this.stopPolling()
    if (this.disposed || this.pollMs <= 0 || this.view.state === 'cold') return
    // no-cwd 保留低频率探针，以便之后 cwd 到达时无需重新挂载
    // 即可恢复；其他每个状态都按快照间隔轮询。
    const interval = this.view.state === 'no-cwd' ? NO_CWD_POLL_MS : this.pollMs
    this.timer = setTimeout(() => {
      if (this.disposed || this.inflight !== undefined) return
      void this.refresh()
    }, interval)
  }

  private stopPolling(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private setView(view: GitView): void {
    this.view = view
    for (const listener of [...this.listeners]) listener()
  }
}
