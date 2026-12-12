import { describe, expect, it } from 'vitest'
import { currentWorkingDirectory, seedCutSeq, sliceEvents, type SessionLike } from '../src/adapters/dsh/session-log.ts'
import { collectSubagentWrites } from '../src/adapters/dsh/subagent-adapter.ts'

/**
 * 构造一个 dsh 形状的会话(结构化切片)。
 * 0.2.2-rc.5 的 Session 没有 `events` 属性,同步读是 `snapshotEvents()`。
 */
function session(seq: number, events: Array<{ type: string; time: number; data?: Record<string, unknown> }>): SessionLike {
  const log = events.map((event, index) => ({
    type: event.type,
    seq: index + 1,
    time: event.time,
    data: event.data ?? {},
  }))
  return { seq, snapshotEvents: () => log }
}

describe('sliceEvents', () => {
  it('maps turn/tool events and strips unknown fields', () => {
    const s = session(4, [
      { type: 'turn/start', time: 1000, data: { turn: 1, extra: 'x' } },
      { type: 'tool/call', time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"a"}' } },
      { type: 'tool/result', time: 1200, data: { turn: 1, meta: { diffs: [{ path: 'a' }] }, message: { toolCallId: 'c1' } } },
      { type: 'assistant/message', time: 1300, data: { turn: 1 } },
    ])
    expect(sliceEvents(s)).toEqual([
      { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, time: 1100, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"a"}' } },
      { type: 'tool/result', seq: 3, time: 1200, data: { turn: 1, callId: 'c1', meta: { diffs: [{ path: 'a' }] } } },
    ])
  })

  it('drops malformed tool events (missing fields)', () => {
    const s = session(2, [
      { type: 'tool/call', time: 1000, data: { turn: 1, name: 'x' } }, // 缺 arguments/callId
      { type: 'tool/result', time: 1100, data: { meta: 1 } }, // 缺 turn
    ])
    expect(sliceEvents(s)).toEqual([])
  })

  it('maps session/end-seed so seed filtering can find it', () => {
    const s = session(3, [
      { type: 'session/end-seed', time: 1000 },
      { type: 'turn/start', time: 1100, data: { turn: 1 } },
    ])
    expect(sliceEvents(s).map((e) => e.type)).toEqual(['session/end-seed', 'turn/start'])
  })

  it('preserves the inherited tag of session/end-seed (seed cut marker)', () => {
    const s = session(2, [
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'session/end-seed', time: 1100 }, // 生命周期收尾:不是切点
    ])
    expect(sliceEvents(s)).toEqual([
      { type: 'session/end-seed', seq: 1, time: 1000, data: { inherited: true } },
      { type: 'session/end-seed', seq: 2, time: 1100, data: {} },
    ])
  })

  it('returns [] when the host session has no snapshotEvents (older host degrade)', () => {
    // 旧宿主没有同步读:不抛错,空日志 → 上层自然降级。
    const legacy: SessionLike = { seq: 0 }
    expect(sliceEvents(legacy)).toEqual([])
  })

  it('returns [] for an unknown session', () => {
    expect(sliceEvents(undefined)).toEqual([])
  })

  it('rethrows when snapshotEvents throws (读失败 ≠ 空日志,M3)', () => {
    // M3:方法不存在 → [] (旧宿主兼容);调用抛错 → rethrow。吞成 [] 会把
    // 真实读失败伪装成「这一轮没有任何改动」,是用户看不到的错误。
    const hostile: SessionLike = {
      seq: 1,
      snapshotEvents: () => { throw new Error('session log unavailable') },
    }
    expect(() => sliceEvents(hostile)).toThrow('session log unavailable')
    // 但 cwd 折叠**不**上抛:cwd 是尽力而为的输入,不是被上报的功能。若这里也抛,
    // 异常会从 liveCwd 冒到 snapshotForSession,把「事件读失败」升级成整条
    // snapshot/run 端点失败 —— 而 Git 状态本身不依赖事件日志。
    expect(currentWorkingDirectory({ ...hostile, header: { cwd: '/repo' } })).toBe('/repo')
    expect(currentWorkingDirectory(hostile)).toBeUndefined()
  })
})

describe('user/message — 只认真实人类输入', () => {
  const userMessage = (data: Record<string, unknown>) => ({
    type: 'user/message', time: 1000, data: { content: [{ type: 'text', text: '修复登录' }], ...data },
  })

  it('accepts source.kind === "user" (human prompt)', () => {
    const s = session(1, [userMessage({ source: { kind: 'user' } })])
    expect(sliceEvents(s)).toEqual([
      { type: 'user/message', seq: 1, time: 1000, data: { text: '修复登录' } },
    ])
  })

  it('filters synthetic injections (compact-checkpoint / working-directory) and retry', () => {
    const s = session(4, [
      userMessage({ source: { kind: 'compact-checkpoint', compactionId: 'c1' } }),
      userMessage({ source: { kind: 'working-directory' } }),
      userMessage({ source: { kind: 'retry' } }),
      userMessage({ source: { kind: 'user' } }),
    ])
    expect(sliceEvents(s)).toEqual([
      { type: 'user/message', seq: 4, time: 1000, data: { text: '修复登录' } },
    ])
  })

  it('accepts the browser user-rpc source variant (kind 仍是 "user")', () => {
    // dsh-api-session-controller 声明 'user-rpc' 源:kind 仍是 'user',额外带
    // rpcId/clientTimeZone/principal。按 kind 判断的实现必须照常放行,否则
    // 浏览器提交的真实人类输入会被误判为合成注入而丢掉任务叙事。
    const s = session(1, [userMessage({
      source: { kind: 'user', rpcId: 'req-1', clientTimeZone: 'Asia/Shanghai' },
    })])
    expect(sliceEvents(s)).toEqual([
      { type: 'user/message', seq: 1, time: 1000, data: { text: '修复登录' } },
    ])
  })

  it('treats a missing/unknown source as non-human (defensive)', () => {
    const s = session(2, [
      userMessage({}), // 缺 source:来源不明的导入/历史事件
      userMessage({ source: { kind: 'agent-instructions' } }),
    ])
    expect(sliceEvents(s)).toEqual([])
  })
})

describe('currentWorkingDirectory', () => {
  it('falls back to header.cwd when no working-directory/change event exists', () => {
    const s: SessionLike = { seq: 1, header: { cwd: '/repo' }, snapshotEvents: () => [] }
    expect(currentWorkingDirectory(s)).toBe('/repo')
  })

  it('takes the LAST working-directory/change cwd', () => {
    const s = session(3, [
      { type: 'working-directory/change', time: 1000, data: { cwd: '/first' } },
      { type: 'working-directory/change', time: 2000, data: { cwd: '/second' } },
      { type: 'turn/start', time: 3000, data: { turn: 1 } },
    ])
    expect(currentWorkingDirectory(s)).toBe('/second')
  })

  it('degrades to header.cwd when the log read throws (cwd 不是被上报的功能)', () => {
    // 与 sliceEvents 的 rethrow 语义刻意不同：cwd 失败只降级，不能让
    // snapshot/run 端点跟着失败（Git 状态不依赖事件日志）。
    const s: SessionLike = {
      seq: 1,
      header: { cwd: '/original' },
      snapshotEvents: () => { throw new Error('log unavailable') },
    }
    expect(currentWorkingDirectory(s)).toBe('/original')
  })

  it('returns undefined for a missing session and keeps the header fallback for older hosts', () => {
    expect(currentWorkingDirectory(undefined)).toBeUndefined()
    expect(currentWorkingDirectory({ header: { cwd: '/repo' } })).toBe('/repo')
    expect(currentWorkingDirectory({})).toBeUndefined()
  })

  it('does not leak working-directory/change into the turn slice', () => {
    const s = session(1, [{ type: 'working-directory/change', time: 1000, data: { cwd: '/repo' } }])
    expect(sliceEvents(s)).toEqual([])
  })
})

describe('seedCutSeq — seed 切点只认 tagged 边界', () => {
  const slicesOf = (events: Array<{ type: string; time: number; data?: Record<string, unknown> }>) =>
    sliceEvents(session(events.length, events))

  it('takes the LAST tagged session/end-seed as the cut (seq + 1)', () => {
    const slices = slicesOf([
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'session/end-seed', time: 1100 }, // 生命周期收尾:不是切点
      { type: 'session/end-seed', time: 1200, data: { inherited: true } },
    ])
    // 最后一个 tagged 是 seq 3 → 切点 4;untagged 的 seq 2 不得移动切点
    // (把它当切点会把恢复前尚未快照的本会话工作误判为「他人的 seed」丢掉)。
    expect(seedCutSeq(slices)).toBe(4)
  })

  it('returns 0 when only untagged boundaries exist (整条日志归本会话)', () => {
    expect(seedCutSeq(slicesOf([
      { type: 'session/end-seed', time: 1000 },
      { type: 'turn/start', time: 1100, data: { turn: 1 } },
    ]))).toBe(0)
    expect(seedCutSeq([])).toBe(0)
  })
})

describe('collectSubagentWrites', () => {
  const presenter = { presentCall: (name: string, args: unknown) => {
    const record = args as { file_path?: unknown }
    return typeof record.file_path === 'string' ? { card: 'diff', diffs: [{ path: record.file_path }] } : undefined
  } }

  /** 扁平 header(#0.2.2-rc.5 SessionHeader,无 meta 层)。 */
  const childHeader = { origin: 'subagent' as const, parentSession: 'parent' }

  it('attributes child writes after the seed boundary to the parent turn', () => {
    const child = session(7, [
      // seed = 父日志(归父,应跳过)
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'turn/start', time: 1500, data: { turn: 1 } },
      { type: 'tool/call', time: 1600, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"sub/out.ts"}' } },
    ])
    const sessions = {
      get: (id: string): SessionLike | undefined => id === 'child-1' ? child : undefined,
      list: () => [{ id: 'child-1', header: childHeader }],
    }
    const parentTurns = [{ turn: 2, startAt: 1400, endAt: 2000 }]
    const result = collectSubagentWrites('parent', parentTurns, sessions, '/repo', latePresenter)
    expect(result.get(2)).toEqual([{ path: 'sub/out.ts', authoritative: true }])
  })

  it('attributes a late child call after the parent turn end to the closest preceding turn (P2-4)', () => {
    const child = session(4, [
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'tool/call', time: 3000, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"x.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const parentTurns = [{ turn: 1, startAt: 1000, endAt: 2000 }] // 子调用 3000 在窗口外:晚到结算
    const result = collectSubagentWrites('parent', parentTurns, sessions, '/repo', latePresenter)
    expect(result.get(1)).toEqual([{ path: 'x.ts', authoritative: true }])
  })

  it('ignores cold children and missing subagents service', () => {
    const sessionsCold = {
      get: () => undefined, // 冷子会话
      list: () => [{ id: 'c', header: childHeader }],
    }
    expect(collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: null }], sessionsCold, '/repo', presenter).size).toBe(0)
    expect(collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: null }], undefined, '/repo', presenter).size).toBe(0)
  })

  it('never folds seed (parent) tool calls into the child work', () => {
    const child = session(6, [
      { type: 'turn/start', time: 500, data: { turn: 1 } },
      { type: 'tool/call', time: 600, data: { turn: 1, callId: 'p1', name: 'write', arguments: '{"file_path":"parent-seed.ts"}' } },
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'turn/start', time: 1500, data: { turn: 2 } },
      { type: 'tool/call', time: 1600, data: { turn: 2, callId: 'c1', name: 'write', arguments: '{"file_path":"child.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 1200, endAt: 2000 }], sessions, '/repo', latePresenter)
    const paths = (result.get(1) ?? []).map((detail) => detail.path)
    expect(paths).toContain('child.ts')
    expect(paths).not.toContain('parent-seed.ts')
  })

  it('does NOT treat an untagged session/end-seed as a seed cut', () => {
    // untagged = restore/resume 的生命周期边界。若误当切点,恢复前尚未
    // 落盘的子会话工作在重启后会被整段丢弃。
    const child = session(5, [
      { type: 'turn/start', time: 500, data: { turn: 1 } },
      { type: 'tool/call', time: 600, data: { turn: 1, callId: 'own', name: 'write', arguments: '{"file_path":"own-before-resume.ts"}' } },
      { type: 'session/end-seed', time: 1000 }, // 恢复收尾(无 tag)
      { type: 'tool/call', time: 1600, data: { turn: 1, callId: 'c2', name: 'write', arguments: '{"file_path":"after.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 400, endAt: 2000 }], sessions, '/repo', latePresenter)
    const paths = (result.get(1) ?? []).map((detail) => detail.path)
    expect(paths).toEqual(['own-before-resume.ts', 'after.ts'])
  })

  it('uses the LAST tagged marker as the cut (nested fork markers)', () => {
    // fork seed 可携带祖先的 tagged 标记;只有最后一个才是本会话的切点。
    const child = session(6, [
      { type: 'tool/call', time: 300, data: { turn: 1, callId: 'ancestor', name: 'write', arguments: '{"file_path":"ancestor.ts"}' } },
      { type: 'session/end-seed', time: 500, data: { inherited: true } },
      { type: 'tool/call', time: 600, data: { turn: 1, callId: 'intermediate', name: 'write', arguments: '{"file_path":"intermediate.ts"}' } },
      { type: 'session/end-seed', time: 900, data: { inherited: true } },
      { type: 'tool/call', time: 1600, data: { turn: 1, callId: 'own', name: 'write', arguments: '{"file_path":"own.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: 2000 }], sessions, '/repo', latePresenter)
    const paths = (result.get(1) ?? []).map((detail) => detail.path)
    expect(paths).toEqual(['own.ts'])
  })

  it('classifies only flat-header origin/parentSession children (no meta layer)', () => {
    const call = { type: 'tool/call', time: 600, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"x.ts"}' } }
    const forkChild = session(2, [{ ...call, data: { turn: 1, callId: 'f', name: 'write', arguments: '{"file_path":"fork.ts"}' } }])
    const subChild = session(2, [call])
    const sessions = {
      get: (id: string) => (id === 'fork' ? forkChild : subChild),
      list: () => [
        { id: 'fork', header: { parentSession: 'parent' } }, // 历史普通 fork:parentSession 单独存在,不是 subagent
        { id: 'nested', header: { origin: 'subagent' as const, parentSession: 'parent' } },
      ],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: 2000 }], sessions, '/repo', latePresenter)
    expect((result.get(1) ?? []).map((detail) => detail.path)).toEqual(['x.ts'])
  })
})

const latePresenter = { presentCall: (name: string, args: unknown) => {
  const record = args as { file_path?: unknown }
  return typeof record.file_path === 'string' ? { card: 'diff', diffs: [{ path: record.file_path }] } : undefined
} }

describe('collectSubagentWrites — 晚到结算归属(P2-4 回归)', () => {
  const childHeader = { origin: 'subagent' as const, parentSession: 'parent' }

  it('a late write in the inter-turn gap goes to the closest preceding turn, not the next running turn', () => {
    // 父 turn 1 [1000, 2000];turn 2 [4000, running];子代理写入 2500——
    // 在间隙内:归最近前序 turn(turn 1),不误入 running turn 2。
    const child = session(4, [
      { type: 'session/end-seed', time: 1000, data: { inherited: true } },
      { type: 'tool/call', time: 2500, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"late.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const result = collectSubagentWrites('parent', [
      { turn: 1, startAt: 1000, endAt: 2000 },
      { turn: 2, startAt: 4000, endAt: null },
    ], sessions, '/repo', latePresenter)
    expect(result.get(1)?.map((d) => d.path)).toEqual(['late.ts'])
    expect(result.get(2)).toBeUndefined()
  })

  it('still drops child calls predating every parent turn', () => {
    const child = session(3, [
      { type: 'session/end-seed', time: 100, data: { inherited: true } },
      { type: 'tool/call', time: 500, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"orphan.ts"}' } },
    ])
    const sessions = {
      get: () => child,
      list: () => [{ id: 'c', header: childHeader }],
    }
    const result = collectSubagentWrites('parent', [
      { turn: 1, startAt: 1000, endAt: 2000 },
    ], sessions, '/repo', latePresenter)
    expect(result.size).toBe(0)
  })
})

describe('collectSubagentWrites — 子树闭包含孙代(M4)', () => {
  const call = (time: number, callId: string, path: string) => ({
    type: 'tool/call' as const,
    time,
    data: { turn: 1, callId, name: 'write', arguments: JSON.stringify({ file_path: path }) },
  })
  const seed = { type: 'session/end-seed' as const, time: 500, data: { inherited: true } }

  it('attributes grandchild (depth-2) writes to the parent turn instead of external', () => {
    // 父 → child → grand。旧的「只匹配直接子会话」实现漏掉 grand,而 sibling
    // 适配器又把整棵子树排除 → grand 的写入既非 internal 也非 sibling,落 external。
    const child = session(2, [seed, call(1500, 'c1', 'child/out.ts')])
    const grand = session(2, [seed, call(1600, 'g1', 'grand/out.ts')])
    const sessions = {
      get: (id: string) => (id === 'child' ? child : id === 'grand' ? grand : undefined),
      list: () => [
        { id: 'child', header: { origin: 'subagent' as const, parentSession: 'parent' } },
        { id: 'grand', header: { origin: 'subagent' as const, parentSession: 'child' } },
      ],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: 2000 }], sessions, '/repo', latePresenter)
    expect((result.get(1) ?? []).map((detail) => detail.path).sort()).toEqual(['child/out.ts', 'grand/out.ts'])
  })

  it('does not walk a parentSession-only link (origin is the classifier, per rc.5)', () => {
    // rc.5:SessionHeader.parentSession「Presence alone does not classify a Session
    // as a subagent; use origin」——历史普通 fork 可能只带 parentSession。
    const child = session(2, [seed, call(1500, 'c1', 'child/out.ts')])
    const forkLike = session(2, [seed, call(1600, 'g1', 'fork/out.ts')])
    const sessions = {
      get: (id: string) => (id === 'child' ? child : id === 'fork' ? forkLike : undefined),
      list: () => [
        { id: 'child', header: { origin: 'subagent' as const, parentSession: 'parent' } },
        { id: 'fork', header: { parentSession: 'child' } }, // 无 origin:不可沿此链下探
      ],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: 2000 }], sessions, '/repo', latePresenter)
    expect((result.get(1) ?? []).map((detail) => detail.path)).toEqual(['child/out.ts'])
  })
})

describe('collectSubagentWrites — 外部子会话读日志失败只跳过自己(M3)', () => {
  it('skips a throwing child session and keeps attributing the healthy ones', () => {
    const good = session(2, [
      { type: 'session/end-seed', time: 500, data: { inherited: true } },
      { type: 'tool/call', time: 1600, data: { turn: 1, callId: 'c1', name: 'write', arguments: '{"file_path":"good.ts"}' } },
    ])
    const hostile: SessionLike = {
      seq: 1,
      snapshotEvents: () => { throw new Error('session log unavailable') },
    }
    const sessions = {
      get: (id: string) => (id === 'good' ? good : id === 'bad' ? hostile : undefined),
      list: () => [
        { id: 'good', header: { origin: 'subagent' as const, parentSession: 'parent' } },
        { id: 'bad', header: { origin: 'subagent' as const, parentSession: 'parent' } },
      ],
    }
    const result = collectSubagentWrites('parent', [{ turn: 1, startAt: 0, endAt: 2000 }], sessions, '/repo', latePresenter)
    expect((result.get(1) ?? []).map((detail) => detail.path)).toEqual(['good.ts'])
  })
})
