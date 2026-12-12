/**
 * Turn 工作记录的 per-session 编排状态机(纯业务层,零框架依赖)。
 *
 * 职责:持有每个会话的 TurnLog + ObservationLog,驱动增量折叠、
 * 观测更新、记录组装与观测持久化(去抖落盘 / 恢复对账),并把
 * 对账所需的 git 探针与持久化通道作为注入面暴露给适配层。
 *
 * 时序约定(调用方):
 *   1. `ensure(sessionId, probe)` 首次访问:建态并**后台**恢复观测
 *      (读文件 + 对账)。恢复不阻塞组装——internal 由会话日志保证,
 *      external 在恢复完成前暂缺,落定后自然补齐;
 *   2. `fold(sessionId, events, fromSeq)` 每个新事件批次(增量);
 *   3. `observe(sessionId, changes, now, truncated)` 每轮 snapshot 后;
 *   4. `headAdvanced(sessionId, commitPaths, now)` HEAD 前移时;
 *   5. `assemble(sessionId, deps)` 产出对外记录;
 *   6. `flush(sessionId)` / `flushAll()`(返回落盘 Promise) / `disposeSession(sessionId)`。
 */

import { ObservationLog, type ObservationPersistence } from './observation.ts'
import { decodeFingerprints, decodeNarratives, decodeObservations, encodeFingerprints, encodeNarratives, encodeObservations } from './obs-file.ts'
import { TurnLog, type FoldedTurn } from './turns.ts'
import { assembleAll, type AssembleDeps, type TurnWorkRecord } from './record-assembly.ts'

/** 观测落盘去抖窗口(ms):连续轮询合并为一次写盘。 */
export const OBS_FLUSH_DEBOUNCE_MS = 5000

/** 恢复对账的单会话探针路径上限(超出部分按 reverted 处理)。 */
export const RECONCILE_PROBE_CAP = 50

/** 恢复对账探针:某路径是否出现于新提交(host 用 git log 实现)。 */
export interface CommitProbe {
  isCommitted(path: string): Promise<boolean>
}

/** 单会话内部状态。 */
interface SessionState {
  readonly log: TurnLog
  readonly observations: ObservationLog
  dirty: boolean
  /** 叙事有新捕获未落盘(与观测 dirty 独立,各自按需写盘)。 */
  narrDirty: boolean
  /** turn 边界指纹:turn → 边界时刻的变更路径集(检查点基础)。 */
  readonly fingerprints: Map<number, ReadonlySet<string>>
  fpDirty: boolean
  lastHead: string | null | undefined
}

/** 观测持久化通道工厂(host 按 sessionId 封装插件数据存储)。 */
export type PersistenceFactory = (sessionId: string) => ObservationPersistence

export class RecordStore {
  private readonly states = new Map<string, SessionState>()
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly persistenceFor: PersistenceFactory,
    private readonly flushDebounceMs: number = OBS_FLUSH_DEBOUNCE_MS,
    /** 叙事持久化通道(缺省 = 叙事仅内存态,重启后依赖事件日志重折)。 */
    private readonly narrativeFor?: PersistenceFactory,
    /** 指纹持久化通道(缺省 = 指纹仅内存态,重启后从最新 turn 重新积累)。 */
    private readonly fingerprintFor?: PersistenceFactory,
  ) {}

  /** 会话状态是否存在(会话列表/测试用)。 */
  has(sessionId: string): boolean {
    return this.states.has(sessionId)
  }

  /** 懒建会话状态并触发后台恢复(幂等)。 */
  ensure(sessionId: string, probe: CommitProbe): void {
    const state = this.states.get(sessionId)
    if (state !== undefined) return
    const created = this.newState()
    this.states.set(sessionId, created)
    void this.restore(sessionId, created, probe).catch(() => {
      // 恢复失败(读损坏/IO):静默保持内存默认态——观测从零开始,不崩溃。
      created.dirty = false
    })
  }

  /** 事件折叠(增量;fromSeq 用于子会话 seed 边界)。新捕获叙事 → 落盘调度。 */
  fold(sessionId: string, events: Parameters<TurnLog['append']>[0], fromSeq = 0): void {
    const state = this.require(sessionId)
    const narrated = state.log.append(events, fromSeq)
    if (narrated.length > 0 && this.narrativeFor !== undefined) {
      state.narrDirty = true
      this.scheduleFlush(sessionId, state)
    }
  }

  /** 观测更新(snapshot 后)。仅在观测实际变化时安排落盘(避免写放大)。 */
  observe(sessionId: string, changes: readonly (import('./types.ts').GitChange)[], now: number, truncated = false): void {
    const state = this.require(sessionId)
    const changed = state.observations.update(changes, now, truncated)
    if (changed) {
      state.dirty = true
      this.scheduleFlush(sessionId, state)
    }
  }

  /** HEAD 前移:提交路径标注 committedAt。 */
  headAdvanced(sessionId: string, commitPaths: readonly string[], now: number): void {
    const state = this.require(sessionId)
    state.observations.markCommitted(commitPaths, now)
    state.dirty = true
    this.scheduleFlush(sessionId, state)
  }

  /** 作者标签固化(P1-2):当前判定为其他会话 AI 写入的路径一次性标记
   * 到观测时间线并随去抖落盘——兄弟会话离场/宿主重启后归因不漂移。 */
  markSiblingAuthors(sessionId: string, paths: readonly string[]): void {
    const state = this.require(sessionId)
    const marked = state.observations.markSibling(paths)
    if (marked > 0) {
      state.dirty = true
      this.scheduleFlush(sessionId, state)
    }
  }

  /**
   * 记录 HEAD 并检测前移:前移时经 resolveCommits(old, new) 取提交路径映射
   * (调用方执行 git log --format=%H;失败返回 [] 即可,不抛)。未出生(null)
   * 与未变化均不触发。幂等:重复调用同 head 无操作。
   */
  async noteHead(
    sessionId: string,
    head: string | null,
    now: number,
    resolveCommits: (from: string, to: string) => Promise<readonly import('./parser.ts').CommitPath[]> | readonly import('./parser.ts').CommitPath[],
  ): Promise<void> {
    const state = this.require(sessionId)
    const previous = state.lastHead
    state.lastHead = head
    if (head === null || previous === undefined || previous === null || previous === head) return
    let commits: readonly import('./parser.ts').CommitPath[]
    try {
      commits = await resolveCommits(previous, head)
    } catch {
      return
    }
    if (commits.length === 0) return
    state.observations.markCommitted(commits, now)
    state.dirty = true
    this.scheduleFlush(sessionId, state)
  }

  /** 会话折叠后的 turn 列表(组装/子会话归并用)。 */
  turns(sessionId: string): readonly FoldedTurn[] {
    return this.require(sessionId).log.turns
  }

  /** 组装对外记录。 */
  assemble(sessionId: string, deps: Omit<AssembleDeps, 'log' | 'observations'>): readonly TurnWorkRecord[] {
    const state = this.require(sessionId)
    return assembleAll({
      log: state.log,
      observations: state.observations,
      ...deps,
      // 指纹随组装注入(fresh 标记派生;缺省无指纹 → fresh 恒缺省)。
      ...(deps.fingerprints !== undefined ? {} : { fingerprints: state.fingerprints }),
    })
  }

  /**
   * turn 边界指纹捕获(检查点基础,L4):每次 snapshot 后调用——把当前
   * 变更路径集记到**最新 turn**(该 turn 首次被观测到的边界态)。幂等:
   * 已有指纹的 turn 不覆盖;新 turn 出现自然转移。边界时刻为首个观测点
   * (近似,文档化:轮询粒度内的先写后还原不可分)。
   */
  captureFingerprint(sessionId: string, changes: readonly import('./types.ts').GitChange[], _now: number): void {
    const state = this.require(sessionId)
    const turns = state.log.turns
    const latest = turns[turns.length - 1]
    if (latest === undefined || state.fingerprints.has(latest.turn)) return
    state.fingerprints.set(latest.turn, new Set(changes.map((change) => change.path)))
    if (this.fingerprintFor !== undefined) {
      state.fpDirty = true
      this.scheduleFlush(sessionId, state)
    }
  }

  /** 指纹只读视图(诊断/测试)。 */
  fingerprints(sessionId: string): ReadonlyMap<number, ReadonlySet<string>> {
    return this.require(sessionId).fingerprints
  }

  /** 立即冲刷一个会话的观测落盘。 */
  flush(sessionId: string): void {
    const state = this.require(sessionId)
    this.cancelFlush(sessionId)
    void this.persist(sessionId, state)
  }

  /**
   * 冲刷全部会话(宿主 dispose 时),**返回落盘完成的 Promise**。
   *
   * 为什么返回 Promise:fire-and-forget 的清理器只保证「已开始写盘」,宿主
   * fiber 卸载/进程退出不会等它完成 → 最后一个去抖窗口的观测会丢。cordis 的
   * 异步 disposer 会被 await(vendor/cordis/src/fiber.ts:77-93,421-448),
   * 所以调用方(host/index.ts 的 ctx.effect)可以直接 `await` 本方法。
   * allSettled:单个会话写失败不阻断其余会话(失败原因已由 persist 内部
   * 记回 dirty,留给下次补写)。
   */
  async flushAll(): Promise<void> {
    const writes: Promise<void>[] = []
    for (const [sessionId, state] of this.states) {
      writes.push(this.persist(sessionId, state))
    }
    await Promise.allSettled(writes)
  }

  /** 会话离开内存:冲刷并释放状态。
   *
   * 这里保持 fire-and-forget(不返回 Promise):被 `session/disposed` 事件
   * 回调同步调用,事件系统无法 await;而 disposeAll 路径(宿主卸载)才有
   * 「进程即将退出、必须等落盘」的语义,由 `flushAll()` 承担。session 离开
   * 内存后插件仍存活,未完成的写盘会在下一轮/宿主卸载时补写。
   */
  disposeSession(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state === undefined) return
    this.cancelFlush(sessionId)
    void this.persist(sessionId, state)
    this.states.delete(sessionId)
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  private newState(): SessionState {
    return {
      log: new TurnLog(),
      observations: new ObservationLog(),
      dirty: false,
      narrDirty: false,
      fingerprints: new Map<number, ReadonlySet<string>>(),
      fpDirty: false,
      lastHead: undefined,
    }
  }

  private require(sessionId: string): SessionState {
    const state = this.states.get(sessionId)
    if (state === undefined) {
      // 未 ensure 的调用(如纯查询路径):建空态,无持久化钩子。
      const created = this.newState()
      this.states.set(sessionId, created)
      return created
    }
    return state
  }

  private async restore(sessionId: string, state: SessionState, probe: CommitProbe): Promise<void> {
    const raw = await this.persistenceFor(sessionId).read()
    const entries = raw === null ? [] : (decodeObservations(raw) ?? [])
    state.observations.restore(entries)
    // 对账:消失且未标提交的条目 → 探针判定 committed/reverted。
    const candidates = entries
      .filter((entry) => entry.committedAt === null)
      .slice(0, RECONCILE_PROBE_CAP)
    const committed: string[] = []
    for (const entry of candidates) {
      try {
        if (await probe.isCommitted(entry.path)) committed.push(entry.path)
      } catch {
        // 探针失败(仓库不可用等):该条目保持 reverted,不阻塞恢复。
      }
    }
    if (committed.length > 0) state.observations.markCommitted(committed, Date.now())
    state.dirty = true
    // 叙事恢复:compaction 折叠掉的旧 user/message 事件由磁盘叙事补齐
    // (折叠器新捕获值优先——restoreNarratives 只填 null 槽位)。
    if (this.narrativeFor !== undefined) {
      try {
        const narrRaw = await this.narrativeFor(sessionId).read()
        if (narrRaw !== null) state.log.restoreNarratives(decodeNarratives(narrRaw) ?? [])
      } catch {
        // 叙事读取失败:不阻断观测恢复,叙事退化为内存态。
      }
    }
    // 指纹恢复:宿主重启后历史 turn 边界态不丢(fresh 标记跨重启成立)。
    if (this.fingerprintFor !== undefined) {
      try {
        const fpRaw = await this.fingerprintFor(sessionId).read()
        if (fpRaw !== null) {
          for (const entry of decodeFingerprints(fpRaw) ?? []) {
            if (!state.fingerprints.has(entry.turn)) {
              state.fingerprints.set(entry.turn, new Set(entry.paths))
            }
          }
        }
      } catch {
        // 指纹读取失败:不阻断恢复,最新 turn 起重新积累。
      }
    }
  }

  private scheduleFlush(sessionId: string, state: SessionState): void {
    this.cancelFlush(sessionId)
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionId)
      void this.persist(sessionId, state)
    }, this.flushDebounceMs)
    this.flushTimers.set(sessionId, timer)
  }

  private cancelFlush(sessionId: string): void {
    const timer = this.flushTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.flushTimers.delete(sessionId)
    }
  }

  private async persist(sessionId: string, state: SessionState): Promise<void> {
    if (state.dirty) {
      const encoded = encodeObservations(state.observations.serialize())
      state.dirty = false
      try {
        await this.persistenceFor(sessionId).write(encoded)
      } catch {
        // 写失败(IO/超限):内存态保留,标记 dirty 供下次补写;不崩溃。
        state.dirty = true
      }
    }
    if (state.narrDirty && this.narrativeFor !== undefined) {
      const encodedNarr = encodeNarratives(state.log.narratives())
      state.narrDirty = false
      try {
        await this.narrativeFor(sessionId).write(encodedNarr)
      } catch {
        state.narrDirty = true
      }
    }
    if (state.fpDirty && this.fingerprintFor !== undefined) {
      const encodedFp = encodeFingerprints(
        [...state.fingerprints].map(([turn, paths]) => ({ turn, paths: [...paths] })),
      )
      state.fpDirty = false
      try {
        await this.fingerprintFor(sessionId).write(encodedFp)
      } catch {
        state.fpDirty = true
      }
    }
  }
}