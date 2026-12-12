import { describe, expect, it } from 'vitest'
import { RecordStore, RECONCILE_PROBE_CAP } from '../src/host/record-store.ts'
import { encodeObservations } from '../src/host/obs-file.ts'
import type { ObservationPersistence } from '../src/host/observation.ts'
import type { PathObservation } from '../src/host/observation.ts'
import type { GitChange } from '../src/host/types.ts'

function change(path: string, status: GitChange['status'] = 'modified'): GitChange {
  return { path, status, staged: false, isDirectory: false }
}

interface MemoryPersistence extends ObservationPersistence {
  written: string | null
}

/** 内存持久化:每会话独立文件(accessor 属性镜像文件内容,便于测试直读)。 */
function memoryPersistence(): MemoryPersistence {
  const file = { written: null as string | null }
  return {
    get written(): string | null { return file.written },
    set written(value: string | null) { file.written = value },
    read: async () => file.written,
    write: async (raw) => { file.written = raw },
  }
}

/** 内存持久化工厂:按 sessionId 存独立文件;reads 与 persistenceFor 同源(懒建)。 */
function memoryFactory(): { persistenceFor(sessionId: string): MemoryPersistence } {
  const files = new Map<string, MemoryPersistence>()
  return {
    persistenceFor: (sessionId) => {
      let file = files.get(sessionId)
      if (file === undefined) {
        file = memoryPersistence()
        files.set(sessionId, file)
      }
      return file
    },
  }
}

const probeNone = { isCommitted: async () => false }

describe('RecordStore', () => {
  it('folds events and assembles internal entries from the session log', () => {
    const { persistenceFor } = memoryFactory()
    const store = new RecordStore(persistenceFor, 0)
    store.ensure('s1', probeNone)
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"a.txt"}' } },
    ])
    store.observe('s1', [change('a.txt')], 1500)
    const records = store.assemble('s1', {
      changes: [change('a.txt')], repoRoot: '/repo', presenter: undefined,
      mtimes: undefined, now: 2000, subagentWrites: new Map(),
    })
    expect(records).toHaveLength(1)
    expect(records[0]?.internal.map((e) => e.path)).toEqual(['a.txt'])
  })

  it('restores persisted observations with reconcile probe (committed paths)', async () => {
    const { persistenceFor } = memoryFactory()
    const persisted: PathObservation[] = [
      { path: 'done.ts', status: 'modified', firstSeenAt: 1000, lastSeenAt: null, committedAt: null, commitHash: null, author: null },
      { path: 'gone.ts', status: 'modified', firstSeenAt: 1100, lastSeenAt: null, committedAt: null, commitHash: null, author: null },
    ]
    persistenceFor('s1').written = encodeObservations(persisted)
    const store = new RecordStore(persistenceFor, 0)
    const probed = new Set<string>()
    store.ensure('s1', {
      isCommitted: async (path) => { probed.add(path); return path === 'done.ts' },
    })
    // 等待后台恢复落定(微任务冲洗)。
    await new Promise((resolve) => setTimeout(resolve, 10))
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, time: 1100, data: { turn: 1, callId: 'c1', name: 'edit', arguments: '{"file_path":"x.ts"}' } },
    ])
    const records = store.assemble('s1', {
      changes: [], repoRoot: '/repo', presenter: undefined,
      mtimes: undefined, now: 3000, subagentWrites: new Map(),
    })
    expect(probed).toEqual(new Set(['done.ts', 'gone.ts']))
    // done.ts 经探针标注 committed;gone.ts 无提交证据 → 中性待定(gone,非断言已还原)。
    expect(records[0]?.external.find((e) => e.path === 'done.ts')?.state).toBe('committed')
    expect(records[0]?.external.find((e) => e.path === 'gone.ts')?.state).toBe('gone')
  })

  it('caps the reconcile probe at RECONCILE_PROBE_CAP', async () => {
    const { persistenceFor } = memoryFactory()
    const persisted: PathObservation[] = Array.from({ length: RECONCILE_PROBE_CAP + 10 }, (_, index) => ({
      path: `f${index}.ts`, status: 'modified' as const, firstSeenAt: 100, lastSeenAt: 200, committedAt: null, commitHash: null, author: null,
    }))
    persistenceFor('s1').written = encodeObservations(persisted)
    const store = new RecordStore(persistenceFor, 0)
    let calls = 0
    store.ensure('s1', { isCommitted: async () => { calls += 1; return false } })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toBe(RECONCILE_PROBE_CAP)
  })

  it('persists observations with debounce and rewrites on flush', async () => {
    const { persistenceFor } = memoryFactory()
    const store = new RecordStore(persistenceFor, 5)
    store.ensure('s1', probeNone)
    store.observe('s1', [change('a.ts')], 1000)
    store.flush('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const raw = persistenceFor('s1').written
    expect(raw).not.toBeNull()
    expect(raw ?? '').toContain('"p":"a.ts"')
    // 再次变更 → flush 覆盖
    store.observe('s1', [change('a.ts'), change('b.ts')], 2000)
    store.flush('s1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(persistenceFor('s1').written ?? '').toContain('"p":"b.ts"')
  })

  it('flushAll() returns a promise that awaits the actual writes (M5)', async () => {
    // 卸载清理器若只「启动」落盘(fire-and-forget),宿主进程直接退出仍会丢
    // 最后一个去抖窗口。这里用可控 gate 证明 flushAll 真的等在写盘上。
    let released = false
    const pending: Array<() => void> = []
    const releaseAll = (): void => {
      released = true
      for (const resolve of pending.splice(0)) resolve()
    }
    let writeStarted = 0
    let writeFinished = 0
    const gated: ObservationPersistence = {
      read: async () => null,
      write: async () => {
        writeStarted += 1
        await new Promise<void>((resolve) => {
          if (released) resolve()
          else pending.push(resolve)
        })
        writeFinished += 1
      },
    }
    const store = new RecordStore(() => gated, 0)
    store.ensure('s1', probeNone) // 后台恢复也会置 dirty → 后续可能再写一次
    store.observe('s1', [change('a.ts')], 1000)
    const flushed = store.flushAll()
    expect(flushed).toBeInstanceOf(Promise)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(writeStarted).toBeGreaterThan(0) // 已开始写盘
    let settled = false
    void flushed.then(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // 写盘尚未完成 → flushAll 不得 resolve(旧实现返回 void,这里等不到 Promise)。
    expect(settled).toBe(false)
    releaseAll()
    await flushed
    expect(writeFinished).toBe(writeStarted) // 全部写盘完成才 resolve
  })

  it('disposeSession flushes and releases state', async () => {
    const { persistenceFor } = memoryFactory()
    const store = new RecordStore(persistenceFor, 0)
    store.ensure('s1', probeNone)
    store.observe('s1', [change('a.ts')], 1000)
    store.disposeSession('s1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(persistenceFor('s1').written).toContain('"p":"a.ts"')
    expect(store.has('s1')).toBe(false)
  })

  it('tracks head advances and resolves commit paths', async () => {
    const { persistenceFor } = memoryFactory()
    const store = new RecordStore(persistenceFor, 0)
    store.ensure('s1', probeNone)
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    ])
    store.observe('s1', [change('a.ts')], 1000)
    let resolved: [string, string] | null = null
    await store.noteHead('s1', 'aaa1111', 1500, (from, to) => {
      resolved = [from, to]
      return [{ path: 'a.ts', hash: 'h'.repeat(40) }]
    })
    expect(resolved).toBeNull() // 首次记录:无前值,不触发
    await store.noteHead('s1', 'bbb2222', 2000, (from, to) => {
      resolved = [from, to]
      return [{ path: 'a.ts', hash: 'h'.repeat(40) }]
    })
    expect(resolved).toEqual(['aaa1111', 'bbb2222'])
    const records = store.assemble('s1', {
      changes: [], repoRoot: '/repo', presenter: undefined,
      mtimes: undefined, now: 3000, subagentWrites: new Map(),
    })
    expect(records[0]?.external[0]).toMatchObject({ path: 'a.ts', state: 'committed' })
    // 同 head 幂等
    await store.noteHead('s1', 'bbb2222', 2500, () => { throw new Error('should not run') })
  })

  it('fails silently when persistence read/write throws', async () => {
    const failing = {
      persistenceFor: () => ({
        read: async () => { throw new Error('io') },
        write: async () => { throw new Error('io') },
      }),
    }
    const store = new RecordStore(failing.persistenceFor, 0)
    store.ensure('s1', probeNone)
    await new Promise((resolve) => setTimeout(resolve, 10))
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    ])
    store.observe('s1', [change('a.ts')], 1000)
    store.flush('s1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    // 不抛错、内存态保留(可继续读记录)。
    const records = store.assemble('s1', {
      changes: [change('a.ts')], repoRoot: '/repo', presenter: undefined,
      mtimes: undefined, now: 2000, subagentWrites: new Map(),
    })
    expect(records[0]?.external).toHaveLength(1)
  })
})
describe('RecordStore narrative persistence (任务叙事落盘)', () => {
  it('persists newly captured narratives and restores them after a restart', async () => {
    const files = new Map<string, MemoryPersistence>()
    const factory = (sessionId: string): MemoryPersistence => {
      let file = files.get(`narr:${sessionId}`)
      if (file === undefined) {
        file = memoryPersistence()
        files.set(`narr:${sessionId}`, file)
      }
      return file
    }
    const events = [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 1050, data: { text: '重构登录模块' } },
      { type: 'tool/call', seq: 3, time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{}' } },
      { type: 'turn/end', seq: 4, time: 2000, data: { turn: 1 } },
    ] as const

    const first = new RecordStore((id) => factory(`obs:${id}`), 0, (id) => factory(id))
    first.ensure('s1', { isCommitted: async () => false })
    first.fold('s1', [...events])
    first.flush('s1')
    await new Promise((resolve) => setImmediate(resolve))
    const raw = files.get('narr:s1')?.written
    expect(raw).toContain('重构登录模块')

    // 重启:事件日志已被 compaction 折叠(只剩窗口骨架),叙事从磁盘恢复。
    const second = new RecordStore((id) => factory(`obs:${id}`), 0, (id) => factory(id))
    second.ensure('s1', { isCommitted: async () => false })
    second.fold('s1', [events[0] as never, events[3] as never])
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    expect(second.turns('s1')[0]?.narrative).toBe('重构登录模块')
  })

  it('skips narrative IO when no channel is provided (memory-only)', () => {
    const store = new RecordStore((id) => memoryPersistence(), 0)
    store.ensure('s1', { isCommitted: async () => false })
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: 1050, data: { text: '内存态叙事' } },
    ])
    store.flush('s1')
    expect(store.turns('s1')[0]?.narrative).toBe('内存态叙事')
  })
})

describe('RecordStore fingerprint (L4 turn 边界指纹)', () => {
  it('captures the boundary path-set on the latest turn once (idempotent)', () => {
    const store = new RecordStore((id) => memoryPersistence(), 0)
    store.ensure('s1', { isCommitted: async () => false })
    store.fold('s1', [
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{}' } },
    ])
    store.captureFingerprint('s1', [change('a.ts'), change('b.ts')], 1500)
    store.captureFingerprint('s1', [change('a.ts')], 1600) // 幂等:不覆盖
    expect([...store.fingerprints('s1').get(1) ?? []]).toEqual(['a.ts', 'b.ts'])
  })

  it('shifts to the new latest turn as it appears; persists and restores', async () => {
    const files = new Map<string, MemoryPersistence>()
    const factory = (sessionId: string): MemoryPersistence => {
      let file = files.get(`fp:${sessionId}`)
      if (file === undefined) {
        file = memoryPersistence()
        files.set(`fp:${sessionId}`, file)
      }
      return file
    }
    const events = (turn: number, seq: number) => [
      { type: 'turn/start', seq, time: 1000 + turn * 1000, data: { turn } },
      { type: 'tool/call', seq: seq + 1, time: 1100 + turn * 1000, data: { turn, callId: `c${turn}`, name: 'write', arguments: '{}' } },
    ] as const
    const first = new RecordStore((id) => memoryPersistence(), 0, undefined, (id) => factory(id))
    first.ensure('s1', { isCommitted: async () => false })
    // 边界捕获与折叠交错:turn 1 边界 → turn 2 出现 → turn 2 边界。
    first.fold('s1', [...events(1, 1)])
    first.captureFingerprint('s1', [change('a.ts')], 1500)
    first.fold('s1', [...events(2, 3)])
    first.captureFingerprint('s1', [change('a.ts'), change('c.ts')], 2600)
    first.flush('s1')
    await new Promise((resolve) => setImmediate(resolve))
    expect(files.get('fp:s1')?.written).toContain('c.ts')

    // 重启:指纹从磁盘恢复(fresh 派生跨重启成立)。
    const second = new RecordStore((id) => memoryPersistence(), 0, undefined, (id) => factory(id))
    second.ensure('s1', { isCommitted: async () => false })
    second.fold('s1', [...events(1, 1), ...events(2, 3)])
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    expect([...second.fingerprints('s1').get(1) ?? []]).toEqual(['a.ts'])
  })
})
